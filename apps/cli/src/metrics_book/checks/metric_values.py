"""Check Values controls and compile every offered metric/field combination."""

import argparse
import json
import sys
import tempfile
from dataclasses import asdict, dataclass
from difflib import get_close_matches
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

from metrics_book.anfra_check.check import anfra_image, stage
from metrics_book.anfra_check.container import (
    AnfraCheckError,
    require_image,
    run_anfra,
    serving,
    stop_on_sigterm,
)
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.metric_values import FILE, SCHEMA, resolve
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.rules import same_name


@dataclass(frozen=True)
class Finding:
    code: str
    field: str
    value: object
    rule: str
    suggestion: str
    file: str


def check_root(root: Path) -> list[Finding]:
    path = root / FILE
    if not path.is_file():
        return []
    document: dict[str, Any] = parse_yaml(str(path), path.read_text())
    errors = list(
        Draft202012Validator(json.loads(SCHEMA.read_text())).iter_errors(document)
    )
    if errors:
        return [
            Finding(
                "metric_values.schema",
                ".".join(map(str, e.absolute_path)),
                e.instance,
                e.message,
                "Use the metric_values schema",
                str(path),
            )
            for e in errors
        ]
    blocks = read_repo(root)
    datasets = [block for block in blocks if block.kind == "dataset"]
    fields_by_name = {
        f"{block.name}.{field.name}": field
        for block in blocks
        for field in block.fields
    }
    known = {
        f"{dataset.name}.{field.name}"
        for dataset in datasets
        for field in dataset.fields
        if field.kind == "metric"
    }
    findings: dict[tuple[str, str, str], Finding] = {}

    def refuse(code: str, field: str, value: str, rule: str, suggestion: str) -> None:
        findings.setdefault(
            (code, field, value),
            Finding(f"metric_values.{code}", field, value, rule, suggestion, str(path)),
        )

    for section, names, kind in (
        ("datasets", {dataset.name for dataset in datasets}, "dataset"),
        ("metrics", known, "metric"),
    ):
        for key in sorted(document.get(section, {}).keys() - names):
            refuse(
                f"unknown_{kind}",
                f"{section}.{key}",
                key,
                f"The key must name an existing {kind}",
                ", ".join(get_close_matches(key, sorted(names), n=3))
                or f"run `mb catalog {section}`",
            )
    bound = {
        field if "." in field else f"{name}.{field}"
        for name, settings in document.get("datasets", {}).items()
        for field in settings.get("breakdowns", {}).values()
    }
    for field in sorted(document.get("value_order", {}).keys() - bound):
        refuse(
            "unknown_breakdown",
            f"value_order.{field}",
            field,
            "An order is for a field a dataset's breakdowns name",
            ", ".join(get_close_matches(field, sorted(bound), n=3))
            or f"Remove value_order.{field}",
        )
    described = {
        key: field for key, field in fields_by_name.items() if field.kind == "dimension"
    }
    for field, names in sorted(document.get("value_names", {}).items()):
        setting = f"value_names.{field}"
        if field not in described:
            refuse(
                "unknown_field",
                setting,
                field,
                "Names are for the values of an existing dimension, as model.field",
                ", ".join(get_close_matches(field, sorted(described), n=3))
                or f"Remove {setting}",
            )
            continue
        flag = described[field].type == "truefalse"
        if flag and (unknown := sorted(names.keys() - {"true", "false"})):
            refuse(
                "value_names_not_text",
                f"{setting}.{unknown[0]}",
                unknown[0],
                "A true/false dimension holds only the values true and false",
                f"Name true and false under {setting}",
            )
        if described[field].type not in ("text", "truefalse"):
            refuse(
                "value_names_not_text",
                setting,
                field,
                "Only the values of a text or true/false dimension have names",
                f"Remove {setting}; a number or a date is shown as it is",
            )
        named: dict[str, list[str]] = {}
        for value, name in names.items():
            named.setdefault(same_name(name), []).append(value)
        for values in named.values():
            if len(values) > 1:
                refuse(
                    "value_name_shared",
                    f"{setting}.{values[1]}",
                    names[values[1]],
                    "Two values of one field need two names: "
                    f"{' and '.join(values)} would read the same",
                    f"Give {' or '.join(values)} another name",
                )
    probes: list[tuple[str, str, list[tuple[str, str, str]]]] = []
    freshness_probes: set[tuple[str, str, str, str]] = set()
    for dataset in datasets:
        for metric in (field for field in dataset.fields if field.kind == "metric"):
            key = f"{dataset.name}.{metric.name}"
            resolved = resolve(document, dataset.name, key)
            for finding in resolved.findings:
                refuse(
                    finding.code,
                    finding.field,
                    finding.value,
                    finding.rule,
                    finding.suggestion,
                )
            freshness = resolved.values.get("freshness_date")
            if isinstance(freshness, str):
                qualified = (
                    freshness if "." in freshness else f"{dataset.name}.{freshness}"
                )
                freshness_field = fields_by_name.get(qualified)
                if freshness_field is None or freshness_field.type != "date":
                    refuse(
                        "freshness_not_date",
                        resolved.freshness_field[0]
                        if resolved.freshness_field
                        else "freshness_date",
                        freshness,
                        "Freshness bounds require a declared date field",
                        "Name the actual fact date or a date dimension "
                        "limited to actual history",
                    )
                    continue
                if resolved.freshness_field:
                    for member in [
                        "",
                        *(value for _, value, name in resolved.fields if name),
                    ]:
                        freshness_probes.add(
                            (
                                dataset.name,
                                resolved.freshness_field[0],
                                freshness,
                                member,
                            )
                        )
            if resolved.fields:
                probes.append((dataset.name, metric.name, list(resolved.fields)))
    if probes or freshness_probes:
        unreachable: dict[tuple[str, str, str, str], dict[str, list[str]]] = {}
        image = anfra_image(root)
        require_image(image)
        with tempfile.TemporaryDirectory(prefix="metric-values-") as folder:
            repo = Path(folder) / "repo"
            stage(root, repo)
            with serving(image, repo) as container:
                # Metadata aggregates actual dates, independently of the metric.
                # Requiring this date to slice a plan would reject shared facts.
                for dataset_name, field, value, member in sorted(freshness_probes):
                    dimensions = f"dimensions {{ {member} }} " if member else ""
                    answer = run_anfra(
                        container,
                        "query",
                        "compile",
                        "--dataset",
                        dataset_name,
                        f"explore {{ {dimensions}measures {{ through: max({value}), "
                        f"since: min({value}) }} }}",
                    )
                    refused = "valid: false" in answer.stderr
                    if answer.returncode and not refused:
                        raise AnfraCheckError(
                            f"anfra compile exited {answer.returncode}: {answer.stderr}"
                        )
                    if refused or "[WARN: NO_SLICE]" in answer.stdout:
                        refuse(
                            "unreachable_freshness",
                            field,
                            value,
                            "Actual date bounds must compile with each offered member",
                            "Use an actual date related to the shared breakdowns",
                        )
                for dataset_name, metric_name, fields in probes:
                    passed = []
                    failed = []
                    for field, value, name in fields:
                        aql = (
                            f"explore {{ dimensions {{ {value} }} "
                            f"measures {{ {metric_name} }} }}"
                        )
                        answer = run_anfra(
                            container,
                            "query",
                            "compile",
                            "--dataset",
                            dataset_name,
                            aql,
                        )
                        # A refusal carries `valid: false`. Any other failure is
                        # anfra's, such as a sidecar that died, not the field's.
                        refused = "valid: false" in answer.stderr
                        if answer.returncode and not refused:
                            raise AnfraCheckError(
                                f"anfra compile exited {answer.returncode}: "
                                f"{answer.stderr}"
                            )
                        if refused or "[WARN: NO_SLICE]" in answer.stdout:
                            failed.append((field, value, name))
                        elif name:
                            passed.append(name)
                    for field, value, name in failed:
                        unreachable.setdefault((dataset_name, field, value, name), {})[
                            metric_name
                        ] = passed
        for (dataset_name, field, value, name), failures in unreachable.items():
            total = sum(key.startswith(f"{dataset_name}.") for key in known)
            suggestion = f"Remove {field}"
            if name and len(failures) < total:
                suggestion = "\n".join(
                    f"metrics.{dataset_name}.{metric}.breakdowns: [{', '.join(passed)}]"
                    for metric, passed in failures.items()
                )
            refuse(
                "unreachable_field",
                field,
                value,
                "The metric must compile by this field without NO_SLICE",
                suggestion,
            )
    return list(findings.values())


def is_metric_values_input(path: Path) -> bool:
    return path.name == FILE or path.suffix == ".aml"


register(
    Check(
        "metric_values",
        "semantic",
        words("{python} -m metrics_book.checks.metric_values {files}"),
        is_metric_values_input,
        needs_docker=True,
    )
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    paths = parser.parse_args().paths
    stop_on_sigterm()
    roots = dict.fromkeys(root for path in paths if (root := semantic_root_of(path)))
    try:
        findings = [finding for root in roots for finding in check_root(root)]
    except (AnfraCheckError, AmlReadError, ProjectError, OSError) as error:
        print(error)
        return 1
    for finding in findings:
        print(json.dumps(asdict(finding) | {"line": None, "what": finding.rule}))
    return int(bool(findings))


if __name__ == "__main__":
    sys.exit(main())
