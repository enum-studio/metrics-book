"""Resolve Values metadata without letting invalid configuration fail a sync."""

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.metric_values import FILE, SCHEMA, resolve
from metrics_book.semantic_rules.aml import AmlBlock


@dataclass(frozen=True)
class Values:
    metrics: dict[str, dict[str, object]]
    warnings: int


def read_values(folder: Path, blocks: tuple[AmlBlock, ...]) -> Values:
    datasets = {block.name for block in blocks if block.kind == "dataset"}
    metrics = {
        f"{block.name}.{field.name}": block.name
        for block in blocks
        for field in block.fields
        if field.kind == "metric"
    }
    warnings = 0
    path = folder / FILE
    try:
        document = parse_yaml(FILE, path.read_text()) if path.is_file() else {}
    except (ProjectError, OSError, UnicodeError):
        document, warnings = {}, 1
    if not isinstance(document, dict):
        document, warnings = {}, warnings + 1
    warnings += len(
        document.keys()
        - {
            "defaults",
            "datasets",
            "metrics",
            "value_names",
            "value_order",
            "value_tones",
            "value_descriptions",
        }
    )
    validator = Draft202012Validator(json.loads(SCHEMA.read_text()))
    levels: dict[str, dict[str, Any]] = {}
    for section, known in (
        ("defaults", {""}),
        ("datasets", datasets),
        ("metrics", set(metrics)),
    ):
        entries = document.get(section, {})
        entries = {"": entries} if section == "defaults" else entries
        levels[section] = {}
        if not isinstance(entries, dict):
            warnings += 1
            continue
        for key, entry in entries.items():
            fragment = {section: entry if section == "defaults" else {key: entry}}
            if key not in known or not validator.is_valid(fragment):
                warnings += 1
                continue
            levels[section][key] = entry
    result = {}
    clean = {**levels, "defaults": levels["defaults"].get("", {})}
    for key, dataset in metrics.items():
        resolved = resolve(clean, dataset, key)
        if resolved.findings:
            warnings += 1
            continue
        result[key] = resolved.values
    return Values(result, warnings)
