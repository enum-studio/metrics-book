"""Read git declarations for operational writes, without executing them."""

import re
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from metrics_book.project import ProjectError, parse_yaml, validate
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.syncs import safe_input

SCHEMAS = {
    "actions": "action",
    "records": "record_type",
    "connections": "connection",
    "alerts": "alert",
}

WRITE_FOLDERS = tuple(SCHEMAS)


@dataclass(frozen=True)
class WriteDefinition:
    folder: str
    name: str
    path: Path
    document: Any
    source: str


def read_writes(root: Path, folder: str) -> Iterator[WriteDefinition]:
    for path in sorted(definition_inputs(root, folder)):
        relative = path.relative_to(root).as_posix()
        safe_input(root, relative)
        pattern = (
            r"[a-z][a-z0-9]*(?:_[a-z0-9]+)*"
            if folder == "connections"
            else r"[a-z][a-z0-9_]*"
        )
        if not re.fullmatch(pattern, path.stem):
            raise ProjectError(f"{relative}: the file stem must match {pattern}")
        if folder == "alerts" and re.fullmatch(
            r"(?:personal|team)_[0-9a-f]{32}", path.stem
        ):
            raise ProjectError(
                f"{relative}: use a different name for this shared alert"
            )
        source = path.read_text(newline="")
        yield WriteDefinition(
            folder, path.stem, path, parse_yaml(relative, source), source
        )


def load_writes(root: Path) -> tuple[WriteDefinition, ...]:
    definitions = tuple(d for folder in SCHEMAS for d in read_writes(root, folder))
    for definition in definitions:
        validate(str(definition.path), definition.document, SCHEMAS[definition.folder])
    return definitions


def connection_names(root: Path) -> tuple[str, ...]:
    names: list[str] = []
    for definition in read_writes(root, "connections"):
        validate(str(definition.path), definition.document, "connection")
        names.extend(
            name
            for name in definition.document["secret_names"]
            if connection_secret(definition.name, name)
        )
    return tuple(names)


def connection_secret(connection: str, name: str) -> bool:
    # One connection's secrets, unambiguous because neither part holds "__".
    return bool(
        re.fullmatch(
            rf"CONNECTION__{connection.upper()}__[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*", name
        )
    )
