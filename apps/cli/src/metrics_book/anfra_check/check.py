"""anfra validate, and every query and filter of every report, on one semantic root."""

import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

import yaml

from metrics_book.anfra_check.container import (
    AnfraCheckError,
    require_image,
    run_anfra,
    serving,
)
from metrics_book.anfra_check.reports import declarations
from metrics_book.dev import DevError
from metrics_book.dev.images import COMPOSE_FILE, base_images
from metrics_book.output.refusal import Refusal
from metrics_book.project import STACK_FILE
from metrics_book.semantic_roots import ANFRA_EXCLUDES
from metrics_book.semantic_rules.aml import AmlReadError, read_repo

ANFRA_CONFIG = Path(".anfra/config.yml")
# The settings the core gives every repo anfra serves: AQL compiler v2, which
# needs an explicit name for a computed field (docs/decisions/anfra.md).
# stack/project/anfra.Dockerfile writes the same file into each project image.
CORE_ANFRA_SETTINGS = "aql:\n  compiler:\n    version: v2\n"
# Validating compiles against the models alone, so the file the marts' data source
# names never has to exist.
NO_DATABASE = Path("/nonexistent/serve.duckdb")
# Since anfra 0.27 its validate warns of a report that lists no datasets in an
# anfra-datasets meta: anfra's own console would refuse its queries. The core
# serves every report through the api, which names no data app and decides each
# dataset itself, so the warning does not apply and mb check leaves it out
# (docs/decisions/anfra/upgrade_0_28.md).
DATA_APP_VALIDATOR = "data_app"


@dataclass(frozen=True)
class Finding:
    file: Path
    line: int
    message: str
    refusal: Refusal | None = None

    def __str__(self) -> str:
        return f"{_shown(self.file)}:{self.line}: {self.message}"


def config_findings(root: Path) -> list[Finding]:
    path = root / ANFRA_CONFIG
    if not path.is_file():
        return []
    try:
        document = yaml.compose(path.read_text(), Loader=yaml.SafeLoader)
    except (OSError, yaml.YAMLError):
        return [Finding(path, 1, "The anfra config must be readable YAML.")]
    findings: list[Finding] = []

    def visit(node: yaml.Node, parts: tuple[str, ...] = ()) -> None:
        if len(parts) > 3 or not isinstance(node, yaml.MappingNode):
            return
        for key, value in node.value:
            if (
                not isinstance(key, yaml.ScalarNode)
                or key.tag != "tag:yaml.org,2002:str"
            ):
                findings.append(
                    Finding(
                        path, key.start_mark.line + 1, "Anfra config keys must be text."
                    )
                )
                continue
            current = (*parts, key.value)
            if current in {
                ("query", "default", "input", "weekStartDay"),
                ("query", "default", "cache"),
                ("query", "cache"),
                ("query", "locked_defaults"),
                ("aql", "compiler"),
            }:
                findings.append(
                    Finding(
                        path,
                        key.start_mark.line + 1,
                        f"The core controls {'.'.join(current)}; "
                        "use brand.week_starts for weeks and remove this setting.",
                    )
                )
            else:
                visit(value, current)

    if document is not None:
        visit(document)
    return findings


def check_root(root: Path, dialect: str | None = None) -> list[Finding]:
    """What is wrong with the semantic layer at root and with its reports' queries."""
    reserved = config_findings(root)
    if reserved:
        return reserved
    image = anfra_image(root)
    require_image(image)
    with tempfile.TemporaryDirectory(prefix="mb-anfra-check-") as folder:
        repo = Path(folder) / "repo"
        stage(root, repo)
        with serving(image, repo) as container:
            findings = [
                Finding(root / (file or ""), line, message)
                for file, line, message in _complaints(run_anfra(container, "validate"))
            ]
            if findings:
                return findings
            try:
                datasets = [b for b in read_repo(root) if b.kind == "dataset"]
            except AmlReadError as error:
                raise AnfraCheckError(str(error)) from error
            for dataset in datasets:
                answer = run_anfra(
                    container,
                    "query",
                    "validate",
                    "--dataset",
                    dataset.name,
                    "explore { measures { probe: 1 } }",
                )
                findings += [
                    Finding(dataset.path, dataset.start_line, message)
                    for _, _, message in _complaints(answer)
                ]
            for report in _reports(root):
                findings += _check_report(container, report)
    if dialect is not None:
        from metrics_book.anfra_check.dialect import golden_query_failures

        findings += golden_query_failures(root, dialect)
    return findings


def anfra_image(root: Path) -> str:
    """The image a project's compose.yml pins, or the one the core's stack/ pins."""
    home = root.parent
    if (home / STACK_FILE).is_file():
        compose = home / COMPOSE_FILE
    else:
        compose = home.resolve().parents[1] / "stack" / COMPOSE_FILE
    try:
        return base_images(compose)["anfra"]
    except DevError as error:
        raise AnfraCheckError(str(error)) from error


def stage(root: Path, repo: Path, serve: Path = NO_DATABASE) -> None:
    """Copies what anfra reads of root into repo, for a user of the image to read.

    The marts' data source is named as stack/runner serves it: the duckdb file
    serve, read-only."""
    shutil.copytree(
        root, repo, dirs_exist_ok=True, ignore=shutil.ignore_patterns(*ANFRA_EXCLUDES)
    )
    (repo / ANFRA_CONFIG).parent.mkdir()
    (repo / ANFRA_CONFIG).write_text(CORE_ANFRA_SETTINGS)
    database = f"{serve}?access_mode=read_only"
    source = {"type": "duckdb", "connection": {"path": database}}
    (repo / ".anfra/data_sources.yml").write_text(
        yaml.safe_dump({"data_sources": {"serve": source}})
    )
    repo.chmod(0o755)
    for path in repo.rglob("*"):
        path.chmod(0o755 if path.is_dir() else 0o644)


def _reports(root: Path) -> list[Path]:
    return sorted((root / "apps").rglob("*.html"))


def _check_report(container: str, report: Path) -> list[Finding]:
    found, problems = declarations(report.read_text())
    findings = [Finding(report, p.line, p.message) for p in problems]
    for declaration in found:
        if declaration.kind == "query":
            aql = declaration.text
        else:
            # A model's field is a dimension; a bare name is a dataset's metric.
            kind = "dimensions" if "." in declaration.text else "measures"
            aql = f"explore {{ {kind} {{ {declaration.text} }} }}"
        answer = run_anfra(
            container, "query", "validate", "--dataset", declaration.dataset, aql
        )
        findings += [
            Finding(
                report,
                declaration.line + line - 1,
                f"{declaration.kind} '{declaration.name}': {message}",
            )
            for _, line, message in _complaints(answer)
        ]
    return findings


def _complaints(
    answer: subprocess.CompletedProcess[str],
) -> list[tuple[str | None, int, str]]:
    """The (file, line, message) of each thing anfra's answer complains of.

    anfra answers YAML on stdout: `diagnostics` the compiler could not read, and
    `reports` the validators made of what it read. Anything else it says, like a
    dataset it cannot find, is a line on stderr.
    """
    if answer.returncode == 0:
        return []
    document = yaml.safe_load(answer.stdout or answer.stderr)
    if not isinstance(document, dict):
        document = {}
    if isinstance(error := document.get("error"), dict) and error.get("message"):
        return [(None, 1, str(error["message"]).strip())]
    complaints = [
        # `validate` counts from `row`, `query validate` from `line`.
        (d.get("filePath"), d.get("row") or d.get("line") or 1, d["message"].strip())
        for d in document.get("diagnostics") or []
    ]
    for report in document.get("reports") or []:
        if report.get("validator") == DATA_APP_VALIDATOR:
            continue
        trace = report.get("trace") or []
        line = trace[0]["loc"]["line"] if trace else 1
        complaints.append((report.get("filePath"), line, report["message"].strip()))
    if complaints:
        return complaints
    said = (answer.stderr or answer.stdout).strip().removeprefix("Error: ")
    first_line = said.splitlines()[0] if said else f"anfra exited {answer.returncode}"
    return [(None, 1, first_line)]


def _shown(path: Path) -> str:
    """path relative to the repository root, which is the current directory."""
    try:
        return path.resolve().relative_to(Path.cwd().resolve()).as_posix()
    except ValueError:
        return path.as_posix()
