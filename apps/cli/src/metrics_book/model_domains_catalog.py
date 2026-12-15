"""The restricted domains the api decides datasets and models on.

The api image carries this as `catalog/model_domains.json`, root-owned. The api
build makes it in the project's jobs image, from the manifest `dbt parse` wrote
there for the deployed commit and the project's `access/domains.yml`
(docs/specs/2026-11-29-access-by-domain.md, decision 5). A project without
`dbt_project.yml` gets a map with no nodes.

The same build refuses what `mb check` refuses from the manifest
(`project.domain_exposure`): a dataset that exposes a model built on another
domain's restricted one (`domains.restricted_exposed`), a dataset model that
resolves to no node (`domains.unresolved_model`), a model that reads a restricted
relation by its literal name (`domains.literal_restricted_read`), an undeclared
node domain and a model's `meta` domain. So a dataset never serves a restricted
model's data to another domain's readers, even when `mb check` was skipped.

It refuses the two states that would open a restricted dataset without one:
policies that cannot enforce a restricted domain (`domains.policies_outdated`)
and a retired sensitivity tag (`access.sensitivity_tag_retired`), which older
policies closed on and current ones ignore.

For a project with a restricted domain the models are compiled first. That is slow
and decides nothing, so the jobs image does it in a stage Docker's layer cache keeps
(`image_dbt`), and records the checksum of every file it read. `proven_manifest`
takes that compile only when those are the files of this commit
(`domains.compiled_outdated`); every decision above is made here, on every build
whose project files changed.
"""

import argparse
import hashlib
import json
import os
import sys
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from metrics_book.dbt_profile import STAND_IN_ENVIRONMENT, stand_in_target
from metrics_book.output import codes
from metrics_book.project import STACK_FILE, parse_stack
from metrics_book.project.domain_exposure import (
    Problem,
    declaration_problems,
    exposure_problems,
    policies_problems,
    retired_tag_problems,
)
from metrics_book.project.domain_uses import aml_blocks
from metrics_book.project.domains import DBT_PROJECT, load_domains
from metrics_book.project.model_domains import model_domains_document
from metrics_book.project.policy_reads import policy_reads_document

FILE = "model_domains.json"
# What the project's policies read beyond the question: the api keeps no answer
# across requests when any policy reads more (project/policy_reads.py).
POLICY_READS_FILE = "policy_reads.json"
MANIFEST = "transform/target/manifest.json"
# The jobs image's compiled models (`image_dbt compile`), and their record's version.
COMPILED_FILE = "compiled_manifest.json"
COMPILED_VERSION = 1
# dbt compile of a large project on a quiet build host takes well under this.
COMPILE_SECONDS = 600


class ExposedError(Exception):
    """The manifest holds what `mb check` refuses: the build stops."""

    def __init__(self, problems: list[Problem]) -> None:
        self.problems = problems
        super().__init__(
            "\n".join(
                f"{each.code}: {each.field}: {each.rule}; {each.suggestion}"
                for each in problems
            )
        )


class CompileError(Exception):
    """dbt could not compile the project, so what its models read is unknown."""


def _manifest(root: Path) -> Mapping[str, Any]:
    if not (root / DBT_PROJECT).is_file():
        return {}
    loaded = json.loads((root / MANIFEST).read_text())
    if not isinstance(loaded, dict):
        raise ValueError(f"{MANIFEST} is not a JSON object")
    return loaded


def project_warehouse(root: Path) -> str:
    stack = root / STACK_FILE
    if not stack.is_file():
        return "duckdb"
    return parse_stack(stack.read_text(), allow_missing_search=True).warehouse.type


def transform_files(root: Path) -> dict[str, str]:
    """The SHA-256 of every file a dbt compile can read: transform/ with its
    installed packages, without dbt's own target/. A link is its target's path:
    `image_dbt paths` refuses one that leaves transform/."""
    transform = root / "transform"
    found: dict[str, str] = {}
    for directory, folders, files in os.walk(transform, followlinks=False):
        here = Path(directory)
        if here == transform:
            folders[:] = [name for name in folders if name != "target"]
        for name in [*folders, *files]:
            path = here / name
            relative = path.relative_to(transform).as_posix()
            if path.is_symlink():
                found[relative] = f"link:{os.readlink(path)}"
            elif not path.is_dir():
                found[relative] = hashlib.sha256(path.read_bytes()).hexdigest()
    return found


def _outdated(field: str, value: str, rule: str) -> ExposedError:
    return ExposedError(
        [
            Problem(
                codes.DOMAINS_COMPILED_OUTDATED,
                field.split(":", 1)[0],
                field,
                value,
                rule,
                "Run mb build again: it builds the jobs image, which compiles the "
                "models, before the api image. If it refuses again, build once with "
                "an empty Docker build cache.",
            )
        ]
    )


def proven_manifest(root: Path, compiled: Path) -> Mapping[str, Any]:
    """The manifest the jobs image compiled, once it is proved to be made from this
    commit's transform/ files on this commit's warehouse. Docker's layer cache may
    have kept it from an earlier build, and a stale one could leave out a read of a
    restricted model, so anything else raises ExposedError."""
    if not compiled.is_file():
        raise _outdated(
            f"catalog/{COMPILED_FILE}",
            "missing",
            "a project with a restricted domain needs its compiled models, and the "
            "jobs image holds none, so what its models read cannot be known",
        )
    try:
        record = json.loads(compiled.read_text())
    except ValueError:
        record = None
    if not isinstance(record, dict) or record.get("version") != COMPILED_VERSION:
        record = {}
    manifest, files = record.get("manifest"), record.get("files")
    if not isinstance(manifest, dict) or not isinstance(files, dict):
        raise _outdated(
            f"catalog/{COMPILED_FILE}",
            "unreadable",
            f"the compiled models are no record of version {COMPILED_VERSION}, so "
            "what the project's models read cannot be known",
        )
    warehouse = project_warehouse(root)
    if record.get("warehouse") != warehouse:
        raise _outdated(
            f"{STACK_FILE}:warehouse.type",
            warehouse,
            f"the models were compiled for {record.get('warehouse')}, not {warehouse}",
        )
    current = transform_files(root)
    different = sorted(
        name
        for name in current.keys() | files.keys()
        if current.get(name) != files.get(name)
    )
    if different:
        raise _outdated(
            f"transform/{different[0]}",
            str(len(different)),
            "the compiled models were made from other files than this commit's "
            f"transform/ ({len(different)} differ), so what its models read cannot "
            "be known",
        )
    return manifest


def compiled_manifest(root: Path, warehouse: str | None = None) -> Mapping[str, Any]:
    """dbt's manifest from an offline `dbt compile` of the project's own models,
    on a stand-in profile of its warehouse, so each model carries the SQL it reads.
    It is `mb check`'s own offline compile (`dbt_rules.dialect.compile_project`),
    with every route to a warehouse closed; the jobs image's own manifest is left
    as it is. It reads transform/ alone, and stack.yml when `warehouse` is not
    given. Raises CompileError."""
    from metrics_book.dbt_rules.dialect import compile_project
    from metrics_book.dbt_rules.harness import (
        Harness,
        HarnessError,
        HarnessTimeoutError,
    )

    project = root / "transform"
    profile = {
        "metrics_book": {
            "target": "compile",
            "outputs": {
                "compile": stand_in_target(warehouse or project_warehouse(root))
            },
        }
    }
    with tempfile.TemporaryDirectory(prefix="mb-model-domains-") as directory:
        state = Path(directory)
        (state / "profiles.yml").write_text(json.dumps(profile))
        environment = {
            **os.environ,
            "HOME": str(state),
            "DBT_PROFILES_DIR": str(state),
            "DBT_TARGET_PATH": str(state / "target"),
            "DBT_LOG_PATH": str(state / "logs"),
            "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
            **STAND_IN_ENVIRONMENT,
            # The template's macros read a run's id; the nil uuid names no run.
            "MB_RUN_ID": "00000000-0000-0000-0000-000000000000",
        }
        harness = Harness(project, state, environment, COMPILE_SECONDS)
        try:
            loaded = compile_project(harness)
        except HarnessTimeoutError as error:
            # The build has no --timeout-seconds: the bound is COMPILE_SECONDS.
            raise CompileError(
                f"dbt compile did not finish within the build's {COMPILE_SECONDS} "
                "seconds: remove compile-time warehouse queries from the models, "
                "such as run_query or a macro that reads a table"
            ) from error
        except HarnessError as error:
            raise CompileError(f"dbt compile failed: {str(error)[-2000:]}") from error
    if not isinstance(loaded, dict):
        raise CompileError("dbt compile wrote a manifest that is not a JSON object")
    return loaded


def model_domains_catalog(
    root: Path, *, compile: bool = False, compiled: Path | None = None
) -> dict[str, object]:
    """The file's document, or ExposedError naming everything it refuses.

    A project that declares a restricted domain is read from its compiled models, so
    a relation they read that dbt records no edge for travels or is refused
    (`domains.unresolved_relation`), as in `mb check`. The api build passes
    `compiled`, the jobs image's compile, which must be of exactly these files
    (`proven_manifest`). `compile` compiles here instead and raises CompileError
    when dbt cannot."""
    domains = load_domains(root)
    flags = {name: each.restricted for name, each in domains.items()}
    restricted = {name for name, closed in flags.items() if closed}
    manifest: Mapping[str, Any]
    if restricted and (root / DBT_PROJECT).is_file() and compiled is not None:
        manifest = proven_manifest(root, compiled)
    elif restricted and (root / DBT_PROJECT).is_file() and compile:
        manifest = compiled_manifest(root)
    else:
        manifest = _manifest(root)
    blocks = aml_blocks(root)
    problems = [
        *policies_problems(root, sorted(restricted)),
        *retired_tag_problems(root, blocks, domains),
        *declaration_problems(manifest, domains),
        *exposure_problems(manifest, restricted, blocks, root),
    ]
    if problems:
        raise ExposedError(problems)
    return model_domains_document(manifest, flags)


def main(argv: Sequence[str] | None = None) -> int:
    """`python -m metrics_book.model_domains_catalog <project> --output <dir>`."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--compiled",
        type=Path,
        help="the models image_dbt compiled, which a project with a restricted "
        "domain is decided on once they are proved to be of its files",
    )
    arguments = parser.parse_args(argv)
    try:
        document = model_domains_catalog(arguments.root, compiled=arguments.compiled)
    except (ExposedError, CompileError) as error:
        print(error, file=sys.stderr)
        return 1
    (arguments.output / FILE).write_text(json.dumps(document, separators=(",", ":")))
    (arguments.output / POLICY_READS_FILE).write_text(
        policy_reads_document(arguments.root)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
