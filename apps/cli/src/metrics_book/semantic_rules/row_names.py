"""An action whose row nothing names, so whoever confirms it reads the key alone.

The dialog says what an action is for: the row's name, and its key beside it. The name
is what the project's pages already call these rows (project/entity_names.py). A
warning, never a refusal: a key that people know by heart needs no name.
"""

from collections.abc import Sequence
from pathlib import Path

from metrics_book.output import codes
from metrics_book.project import ProjectError
from metrics_book.project.app_operations import app_documents, app_operation_entity
from metrics_book.project.entity_names import (
    attached_records,
    entity_name,
    entity_pages,
    row_entity,
)
from metrics_book.project.pages import Page, load_pages
from metrics_book.project.writes import WriteDefinition, load_writes
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import Problem

RULE = (
    "Whoever confirms an action reads what the row is called, and its key beside it. "
    "The name is the label: of the entity's page, else the one label: that the tables "
    "of these rows share"
)


def _advice(entity: str, pages: Sequence[Page], differ: bool) -> str:
    model = entity.rpartition(".")[0]
    label = f"label: {model}.<the column that names the row>"
    found = entity_pages(entity, pages)
    if found:
        return (
            f"Write {label} on the statement of pages/{found[0].path}.yml, or on a "
            f"table there with rows: {entity}"
        )
    table = (
        "Write the same label: on each of these tables"
        if differ
        else f"Write {label} on a table with rows: {entity}"
    )
    return (
        f"{table}, or make a page for one row, pages/<folder>/"
        f"[{entity.rpartition('.')[2]}].yml, whose statement has "
        f"{label if differ else 'it'}"
    )


def row_name_warnings(
    root: Path, blocks: Sequence[AmlBlock], **_: object
) -> list[Problem]:
    """A warning for each entity whose rows an action starts from and nothing names, or
    two tables name differently. It stands in the first such action's file."""
    home = root.parent
    try:
        writes = load_writes(home)
        actions = [d for d in writes if d.folder == "actions"]
        if not actions:
            return []
        pages = load_pages(home)
        apps = app_documents(home)
    except (OSError, UnicodeError, ProjectError):
        # Another rule refuses the file that cannot be read.
        return []
    attached = attached_records(writes)
    by_entity: dict[str, list[WriteDefinition]] = {}
    for each in actions:
        document = each.document
        entity = row_entity(
            document,
            app_operation_entity(document["target"], apps)
            if "app" in document["target"]
            else document.get("entity"),
            attached,
        )
        if entity is not None:
            by_entity.setdefault(entity, []).append(each)
    problems = []
    for entity, starting in by_entity.items():
        name = entity_name(entity, pages)
        if name.label is not None:
            continue
        first = starting[0]
        shown = ", ".join(each.name for each in starting)
        if name.differ:
            places = " and ".join(f"{label} in {file}" for file, label in name.differ)
            what = f"{shown} says only the key of its row, since its name is {places}"
            code = codes.ACTIONS_ROW_NAMES_DIFFER
        else:
            what = f"{shown} says only the key of its row, since nothing names it"
            code = codes.ACTIONS_ROW_UNNAMED
        problems.append(
            Problem(
                first.path,
                1,
                what,
                code,
                "entity",
                entity,
                RULE,
                _advice(entity, pages, bool(name.differ)),
                severity="warning",
            )
        )
    return problems
