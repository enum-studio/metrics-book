"""A template owns its rows of the project's dbt_project_evaluator exceptions seed,
never the project's own.

The seed is the evaluator's documented way to excuse one model from one rule
(dbt_project_evaluator 1.4.1, docs/customization/exceptions.md): mb init writes
it with a header only, and the project's dbt_project.yml disables the package's
empty copy. A CSV has no comments, so each row names its owner in the `template`
column, `<template>@<version>`, as a label carries `template:`. The evaluator
reads only fct_name, column_name and id_to_exclude. Install appends the
template's rows; removing the template removes them and keeps the project's.
A row is the template's when its label names the template at any version, as a
policy tag block is: a project keeps the rows an earlier version labelled, and a
new version replaces them.
"""

import csv
import hashlib
from collections.abc import Sequence
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.templates import TemplateError
from metrics_book.templates.dbt_files import DBT_PROJECT
from metrics_book.templates.library import Template
from metrics_book.templates.paths import project_path

FILE = "transform/seeds/dbt_project_evaluator_exceptions.csv"
KIND = "evaluator_exceptions"
HEADER = "fct_name,column_name,id_to_exclude,comment,template\n"
COLUMNS = next(csv.reader([HEADER]))


def _owner(template: Template) -> str:
    return f"{template.id}@{template.version}"


def _lines(content: bytes, where: str) -> list[str]:
    lines = content.decode().splitlines(keepends=True)
    if not lines or lines[0].rstrip("\r\n") != HEADER.rstrip("\n"):
        raise TemplateError(f"{where}: start the seed with the header {HEADER.strip()}")
    if not lines[-1].endswith("\n"):
        lines[-1] += "\n"
    return lines


def _owned(line: str, template: Template, where: str, *, exact: bool = False) -> bool:
    fields = next(csv.reader([line]), [])
    if len(fields) != len(COLUMNS):
        raise TemplateError(f"{where}: every row has the columns {HEADER.strip()}")
    if exact:
        return fields[-1] == _owner(template)
    # Any version: a project keeps the rows an earlier version labelled.
    return fields[-1].partition("@")[0] == template.id


def _rows(content: bytes, template: Template, where: str) -> list[str]:
    """The template's rows, in file order."""
    return [
        line for line in _lines(content, where)[1:] if _owned(line, template, where)
    ]


def exception_rows(content: bytes, template: Template) -> bytes | None:
    rows = _rows(content, template, FILE)
    return "".join(rows).encode() if rows else None


def source_rows(template: Template, source: str) -> bytes:
    """The rows the template ships, each labelled with the template."""
    where = f"{template.id}: {source}"
    lines = _lines(project_path(template.root, source).read_bytes(), where)[1:]
    # The template's own source names its own version exactly.
    if not all(_owned(line, template, where, exact=True) for line in lines):
        raise TemplateError(
            f"{where}: label every row with template {_owner(template)}"
        )
    return "".join(lines).encode()


def merge_exceptions(existing: bytes, rows: bytes, template: Template) -> bytes:
    """existing with the template's rows replaced by rows, at the end."""
    header, *lines = _lines(existing, FILE)
    kept = [line for line in lines if not _owned(line, template, FILE)]
    return (header + "".join(kept)).encode() + rows


def _parts(template: Template) -> list[str]:
    sources: list[str] = []
    for part in template.parts:
        if part.kind != KIND:
            continue
        if part.source is None or part.destination != FILE:
            raise TemplateError(f"A {KIND} part names its source and {FILE}")
        sources.append(part.source)
    return sources


def _previous(template: Template, edits: Sequence[str]) -> str | None:
    prefix = f"{KIND}:{template.id}:"
    return next(
        (edit.removeprefix(prefix) for edit in edits if edit.startswith(prefix)), None
    )


def _package_seed_setting(root: Path) -> str | None:
    """What dbt_project.yml says about the package's own exceptions seed:
    None when it is disabled, else the setting found."""
    path = project_path(root, DBT_PROJECT)
    try:
        text = path.read_text()
    except OSError as error:
        raise TemplateError(
            f"{DBT_PROJECT}: cannot be read: {error.strerror or error}",
            suggestion=f"Restore {DBT_PROJECT}, then run mb templates install.",
        ) from error
    try:
        document = parse_yaml(DBT_PROJECT, text)
    except ProjectError as error:
        raise TemplateError(
            f"{DBT_PROJECT}: cannot be parsed: {error}",
            suggestion=f"Fix the YAML in {DBT_PROJECT}, then run mb templates install.",
        ) from error
    node: object = document
    for key in ("seeds", "dbt_project_evaluator", "dbt_project_evaluator_exceptions"):
        node = node.get(key) if isinstance(node, dict) else None
    if isinstance(node, dict):
        for key in ("+enabled", "enabled"):
            if key in node:
                return None if node[key] is False else f"{key}: {node[key]}"
    return "unset"


def reconcile_exceptions(
    root: Path, template: Template, edits: Sequence[str]
) -> tuple[dict[str, str | None], tuple[str, ...]]:
    changes: dict[str, str | None] = {}
    owned: list[str] = []
    for source in _parts(template):
        setting = _package_seed_setting(root)
        if setting is not None:
            raise refuse(
                codes.TEMPLATE_PACKAGE_SEED_ENABLED,
                f"{DBT_PROJECT}: the package's own exceptions seed is not "
                f"disabled, and dbt would fail on two {FILE.rsplit('/', 1)[-1]} "
                "relations",
                field=DBT_PROJECT,
                value=setting,
                suggestion=(
                    f"Add to {DBT_PROJECT}: seeds: dbt_project_evaluator: "
                    "dbt_project_evaluator_exceptions: +enabled: false, "
                    f"then run mb templates install {template.id}."
                ),
            )
        rows = source_rows(template, source)
        target = project_path(root, FILE)
        existing = target.read_bytes() if target.is_file() else HEADER.encode()
        found = exception_rows(existing, template)
        wanted = hashlib.sha256(rows).hexdigest()
        if found is not None and hashlib.sha256(found).hexdigest() not in {
            wanted,
            _previous(template, edits),
        }:
            raise TemplateError(f"{FILE}: template exceptions changed since installed")
        merged = merge_exceptions(existing, rows, template)
        if existing != merged or not target.is_file():
            changes[FILE] = merged.decode()
        owned.append(f"{KIND}:{template.id}:{wanted}")
    return changes, tuple(owned)


def undo_exceptions(
    root: Path, template: Template, edits: Sequence[str], force: bool
) -> dict[str, str | None]:
    """The seed without the template's rows."""
    expected = _previous(template, edits)
    target = project_path(root, FILE)
    if expected is None or not target.is_file():
        return {}
    content = target.read_bytes()
    found = exception_rows(content, template)
    if found is None:
        return {}
    if hashlib.sha256(found).hexdigest() != expected and not force:
        raise TemplateError(f"{FILE}: template exceptions changed since installed")
    return {FILE: merge_exceptions(content, b"", template).decode()}


def exception_problems(
    root: Path, template: Template, edits: Sequence[str]
) -> list[str]:
    for source in _parts(template):
        rows = source_rows(template, source)
        target = project_path(root, FILE)
        found = (
            exception_rows(target.read_bytes(), template) if target.is_file() else None
        )
        expected = f"{KIND}:{template.id}:{hashlib.sha256(rows).hexdigest()}"
        if found != rows or expected not in edits:
            return [f"{FILE}: template exceptions differ from template or lock"]
    return []
