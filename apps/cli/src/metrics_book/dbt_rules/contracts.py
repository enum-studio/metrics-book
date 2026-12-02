"""Check staging fillers against their contracts and report unfilled metrics."""

import argparse
import json
import re
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.dbt_rules.harness import HarnessError, dev_harness
from metrics_book.dbt_rules.modes import _read
from metrics_book.dbt_rules.projects import (
    DBT_PROJECT_FILE,
    conventions_root,
    dbt_project_of,
)
from metrics_book.dbt_rules.rules import (
    MARTS_OUTSIDE_PACKAGES,
    NUMBERED_SUBFOLDERS_IN,
    Document,
    _file,
    _folder_layer,
    _is_default,
    _model_folders,
    model_style,
    own_models,
)
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, as_refusal
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.templates import TemplateError
from metrics_book.templates.copy import definition_references

NOTES = {"staging_contract.unfilled", "staging_contract.column_unfilled"}
FILLS_FILE = "transform/macros/staging_adapters.sql"


# dbt compares the type the warehouse reports for each column, never the yml text:
# Column.translate_type maps STRING to TEXT, Column.is_string groups text, varchar
# and character varying, and the length is not part of the reported type.
STRING_FAMILY = {"string", "text", "varchar", "character varying"}


def _canonical(declared: str | None) -> str:
    text = " ".join((declared or "").lower().split())
    name = re.sub(r"\s*\(\s*\d+\s*\)$", "", text)
    return "string" if name in STRING_FAMILY else text.replace(" ", "")


def contract_models(manifest: Document) -> dict[str, Document]:
    return {
        node["name"]: node
        for node in own_models(manifest)
        if node["config"]["meta"].get("staging_contract") is True
    }


def _parents(node: Document, manifest: Document) -> list[Document]:
    return [
        manifest["nodes"][key]
        for key in node["depends_on"]["nodes"]
        if key in manifest["nodes"]
        and manifest["nodes"][key]["resource_type"] == "model"
    ]


def _reads_records(node: Document, manifest: Document) -> bool:
    """Whether a filler reads nothing but the records source of published records."""
    parents = node["depends_on"]["nodes"]
    return bool(parents) and all(
        manifest["sources"].get(key, {}).get("source_name") == "records"
        for key in parents
    )


def fillers(manifest: Document) -> dict[str, Document]:
    return {
        node["name"]: node
        for contract in contract_models(manifest).values()
        for node in _parents(contract, manifest)
    }


def _package(name: str, conventions: Conventions) -> str | None:
    prefix = next(
        (p for p in conventions.model_prefixes["staging"] if name.startswith(p)), ""
    )
    package, separator, _ = name.removeprefix(prefix).partition("__")
    return package if prefix and separator else None


def _staging_package(node: Document, conventions: Conventions) -> str | None:
    _, folders = _model_folders(node)
    return (
        folders[0]
        if _folder_layer(folders) == "staging"
        else _package(node["name"], conventions)
    )


def _impact(
    contract: Document,
    manifest: Document,
    project: Path,
    styles: dict[str, Conventions],
) -> dict[str, list[str]]:
    seen: set[str] = set()
    pending = [contract["unique_id"]]
    marts: set[str] = set()
    while pending:
        key = pending.pop()
        if key in seen:
            continue
        seen.add(key)
        node = manifest["nodes"].get(key)
        if node is None or node["resource_type"] != "model":
            continue
        if node["name"].startswith(styles.get(key, DEFAULTS).mart_prefixes):
            marts.add(node["name"])
        pending.extend(manifest["child_map"].get(key, []))
    home = conventions_root(project)
    semantic = (home if (home / "stack.yml").is_file() else project) / "semantic"
    blocks = read_repo(semantic) if semantic.exists() else ()
    metrics = {
        f"{block.name}.{metric.name}"
        for block in blocks
        if block.kind == "dataset"
        for metric in block.fields
        if metric.kind == "metric"
        and any(
            ref.kind == "model" and ref.name in marts
            for ref in definition_references(metric, blocks, semantic)
        )
    }
    return {"marts": sorted(marts), "metrics": sorted(metrics)}


def contract_findings(
    manifest: Document,
    project: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    excepted_models: frozenset[str] = frozenset(),
) -> list[dict[str, object]]:
    contracts = contract_models(manifest)
    if not contracts:
        return []
    root = conventions_root(project)
    adapter_models = fillers(manifest)
    styles = {
        node["unique_id"]: model_style(node, project, root, conventions, default_style)
        for node in own_models(manifest)
    }
    findings: list[dict[str, object]] = []

    def add(
        node: Document, code: str, field: str, value: object, rule: str, suggestion: str
    ) -> None:
        findings.append(
            dict(
                file=_file(node, project),
                line=0,
                what=f"{field}: {rule}",
                code=f"staging_contract.{code}",
                field=field,
                value=value,
                rule=rule,
                suggestion=suggestion,
            )
        )

    for node in {**contracts, **adapter_models}.values():
        if not node["contract"]["enforced"]:
            add(
                node,
                "not_enforced",
                node["name"],
                False,
                "Staging contracts and fillers enforce their columns",
                "Set config: {contract: {enforced: true}} in the model's yml",
            )
    for name, contract in contracts.items():
        adapters = _parents(contract, manifest)
        if not adapters:
            impact = _impact(contract, manifest, project, styles)
            add(
                contract,
                "unfilled",
                name,
                impact,
                "No staging model fills this contract; "
                f"marts: {', '.join(impact['marts']) or '(none)'}; "
                f"metrics: {', '.join(impact['metrics']) or '(none)'}",
                f"Add a filler to {FILLS_FILE}",
            )
        samples = [a for a in adapters if "__sample_ecommerce_" in a["name"]]
        # People's published records may sit beside sample rows: a record wins
        # over a sample row for the same key (2026-11-30-metric-budgets.md, B4).
        project_rows = [
            a for a in adapters if a not in samples and not _reads_records(a, manifest)
        ]
        if samples and project_rows:
            add(
                contract,
                "sample_mixed",
                name,
                sorted(a["name"] for a in adapters),
                "Sample rows and project rows must not fill one contract together",
                "mb templates remove ecommerce --sample-only",
            )
        expected = contract["columns"]
        for adapter in adapters:
            actual = adapter["columns"]
            for column in sorted(expected.keys() | actual.keys()):
                field = f"{adapter['name']}.{column}"
                if column not in actual:
                    if expected[column]["meta"].get("optional") is True:
                        continue
                    add(
                        adapter,
                        "column_missing",
                        field,
                        expected[column]["data_type"],
                        "A filler declares every contract column",
                        f"Declare {column} as {expected[column]['data_type']}",
                    )
                elif column not in expected:
                    add(
                        adapter,
                        "column_extra",
                        field,
                        actual[column]["data_type"],
                        "A filler declares only contract columns",
                        f"Remove {column} from the filler's SQL and yml",
                    )
                else:
                    types = [expected[column]["data_type"], actual[column]["data_type"]]
                    if _canonical(types[0]) != _canonical(types[1]):
                        add(
                            adapter,
                            "type_differs",
                            field,
                            types,
                            "A filler's declared type matches its contract",
                            f"Declare the filler column as {types[0]} and cast it as "
                            + (
                                "{{ dbt.type_string() }}"
                                if _canonical(types[0]) == "string"
                                else str(types[0])
                            ),
                        )
                if column in actual and (
                    reason := actual[column]["meta"].get("unfilled")
                ):
                    add(
                        adapter,
                        "column_unfilled",
                        field,
                        reason,
                        "The source cannot fill this column",
                        "Fill the column from your source and remove meta.unfilled",
                    )
    packages = {
        package
        for contract in contracts.values()
        if (package := _staging_package(contract, styles[contract["unique_id"]]))
    }
    for node in own_models(manifest):
        name = node["name"]
        style = styles[node["unique_id"]]
        if name not in contracts and (
            name in adapter_models or _staging_package(node, style) in packages
        ):
            children = manifest["child_map"].get(node["unique_id"], [])
            if not any(
                key in manifest["nodes"]
                and manifest["nodes"][key]["resource_type"] == "model"
                for key in children
            ):
                add(
                    node,
                    "adapter_model_unused",
                    name,
                    0,
                    "A staging model in a contracted package has a model child",
                    "mb templates remove ecommerce --sample-only"
                    if "__sample_ecommerce_" in name
                    else f"List the filler under its contract in {FILLS_FILE} "
                    "or reference it from another staging model",
                )
        if name.startswith(style.unit_tested_prefixes) or (
            name in excepted_models
            and not _is_default(node, project, root, default_style)
            and _folder_layer(_model_folders(node)[1])
            in (NUMBERED_SUBFOLDERS_IN, MARTS_OUTSIDE_PACKAGES)
        ):
            for parent in _parents(node, manifest):
                if parent["name"] not in contracts and (
                    parent["name"] in adapter_models
                    or _staging_package(
                        parent, styles.get(parent["unique_id"], DEFAULTS)
                    )
                    in packages
                ):
                    add(
                        node,
                        "reads_adapter_directly",
                        name,
                        parent["name"],
                        "Downstream models read the staging contract",
                        "Replace the filler ref with a ref to its staging contract",
                    )
    return findings


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    projects: dict[Path, None] = {}
    for path in arguments.paths:
        project = dbt_project_of(path)
        if project is None:
            parser.error(f"{path} is not in a dbt project")
        projects[project] = None
    findings = []
    for project in projects:
        try:
            root = conventions_root(project)
            loaded = load_conventions(root)
            with dev_harness(project) as harness:
                harness.dbt("parse")
                findings.extend(
                    contract_findings(
                        _read(harness.target / "manifest.json"),
                        project,
                        conventions=loaded.conventions if loaded else DEFAULTS,
                        default_style=default_style_paths(root)
                        if loaded
                        else frozenset(),
                        excepted_models=frozenset(
                            e.name
                            for e in loaded.exceptions
                            if e.rule == "models.prefixes" and e.name is not None
                        )
                        if loaded
                        else frozenset(),
                    )
                )
        except (RefusalError, ProjectError) as error:
            findings.extend(
                dict(
                    file=str(project / DBT_PROJECT_FILE),
                    line=0,
                    what=refusal.rule,
                    **asdict(refusal),
                )
                for refusal in as_refusal(error).refusals
            )
        except (HarnessError, AmlReadError, TemplateError) as error:
            findings.append(
                dict(
                    file=str(project / DBT_PROJECT_FILE),
                    line=0,
                    what=str(error),
                    code="check.run",
                    field=str(project),
                    value=None,
                    rule="The project must parse",
                    suggestion="Fix the reported dbt or AML parse error",
                )
            )
    for finding in findings:
        print(json.dumps(finding))
    return int(any(finding["code"] not in NOTES for finding in findings))


if __name__ == "__main__":
    raise SystemExit(main())
