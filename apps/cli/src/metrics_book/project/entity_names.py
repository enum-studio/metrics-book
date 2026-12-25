"""What a row an action starts from is called, read from what labels these rows already.

The `label:` of the entity page of its dimension, as `entity_label` finds it, else the
`label:` that every table of those rows with one agrees on. No key of the action's own:
the dialog that confirms a press then says what the page beside it says.
"""

from collections.abc import Collection, Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from metrics_book.project.action_kinds import starts_from_nothing
from metrics_book.project.pages import Page, entity_label
from metrics_book.project.table_splits import split_tables
from metrics_book.project.writes import WriteDefinition


@dataclass(frozen=True)
class EntityName:
    """`label` is the dimension that names the rows. None where no block labels them, or
    where the places in `differ`, each a file and its label, do not agree."""

    label: str | None
    differ: tuple[tuple[str, str], ...] = ()


def _agreed(found: Collection[tuple[str, str]]) -> EntityName:
    by_label = {label: (file, label) for file, label in reversed(list(found))}
    if len(by_label) == 1:
        return EntityName(next(iter(by_label)))
    return EntityName(None, tuple(sorted(by_label.values())))


def entity_pages(entity: str, pages: Collection[Page]) -> list[Page]:
    """The pages of one entity, without their tabs."""
    name = entity.rpartition(".")[2]
    return [page for page in pages if page.parent is None and page.parameter == name]


def entity_name(entity: str, pages: Collection[Page]) -> EntityName:
    # A label that is the key itself names nothing.
    paged = [
        (f"pages/{page.path}.yml", str(label["dimension"]))
        for page in entity_pages(entity, pages)
        if (label := entity_label(page, pages)) and label["dimension"] != entity
    ]
    if paged:
        return _agreed(paged)
    return _agreed(
        [
            (f"pages/{page.path}.yml", str(table["label"]))
            for page in pages
            for section in page.document["sections"]
            for block in section["blocks"]
            if isinstance(block.get("table"), dict)
            for table in split_tables(block["table"])
            if table.get("rows") == entity and table.get("label", entity) != entity
        ]
    )


def attached_records(writes: Iterable[WriteDefinition]) -> frozenset[str]:
    """The record types that stand on a metric and a day, never on a row."""
    return frozenset(
        d.name for d in writes if d.folder == "records" and "attach" in d.document
    )


def row_entity(
    action: Mapping[str, Any], entity: str | None, attached: Collection[str]
) -> str | None:
    """The entity whose row the action starts from. One without a row has none: a
    create, one on a metric, and an app's operation whose key is the app's own."""
    on_metric = action["target"].get("records") in attached
    return None if on_metric or starts_from_nothing(action) else entity
