"""The shell, page files and schema-backed built-in block catalog."""

import json
import re
from collections.abc import Collection, Iterable, Mapping
from dataclasses import dataclass
from functools import cache
from importlib import resources
from pathlib import Path
from typing import Any, NamedTuple

from metrics_book.project import (
    ProjectError,
    check_names_once,
    parse_yaml,
    validate,
)
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.live_columns import take_live
from metrics_book.project.table_splits import split_tables

PERIODS = (
    "today",
    "yesterday",
    "week_to_date",
    "month_to_date",
    "quarter_to_date",
    "year_to_date",
    "last_7_days",
    "last_30_days",
    "last_month",
    "last_quarter",
    "last_year",
)
COMPARISONS = ("prior_period", "prior_year", "none")
# What the kit_preview job shoots under these names is ours, not a page
# (metrics_book.kit.render, SPECIMEN and NAVIGATION).
RESERVED_PAGES = frozenset({"_specimen", "_nav"})
# The home shows at most this many key numbers (VALUE_TILES in apps/web).
HOME_METRICS = 8


@dataclass(frozen=True)
class Page:
    path: str
    title: str
    kind: str
    parameter: str | None
    document: dict[str, Any]
    parent: str | None = None
    subpages: tuple[str, ...] = ()


def reserved_path(path: str) -> bool:
    """The paths the app answers itself (apps/api/src/services/book.ts): the
    Metrics Book, its areas, Guides and the core's help guides."""
    return (
        path in ("book", "help", "guides")
        or path.startswith("help/")
        or re.fullmatch(r"book/areas/[a-z][a-z0-9_]*", path) is not None
    )


def entity_parameter(path: str) -> str | None:
    match = re.fullmatch(r"\[([^\[\]]+)\]", Path(path).name)
    return match[1] if match else None


@cache
def block_catalog() -> dict[str, Any]:
    schema = resources.files("metrics_book") / "schemas/page.schema.json"
    return dict(json.loads(schema.read_text())["$defs"])


def load_shell(root: Path) -> dict[str, Any]:
    path = root / "shell.yml"
    document: dict[str, Any] = (
        parse_yaml("shell.yml", path.read_text()) if path.exists() else {}
    )
    validate("shell.yml", document, "shell")
    check_names_once(
        "shell.yml", [f["name"] for f in document.get("filters", [])], prefix="filters"
    )
    return document


class MenuEntry(NamedTuple):
    """One page, app or Goals a menu group lists."""

    where: tuple[str | int, ...]
    """Its way under the group: pages, 2, or in a folder pages, 2, pages, 0."""
    entry: str | dict[str, Any]
    folder: dict[str, Any] | None
    """The folder it is in, as written."""

    @property
    def page(self) -> str | None:
        """The page it opens, None for an app or Goals."""
        return self.entry if isinstance(self.entry, str) else self.entry.get("page")


def menu_entries(group: Mapping[str, Any]) -> list[MenuEntry]:
    """What a group of shell.yml lists, in the order of the menu, with the
    entries of its folders in their places. Read a group's pages through this:
    `pages` itself also holds the folders."""
    found = []
    for i, entry in enumerate(group["pages"]):
        if isinstance(entry, dict) and "folder" in entry:
            found += [
                MenuEntry(("pages", i, "pages", j), inside, entry)
                for j, inside in enumerate(entry["pages"])
            ]
        else:
            found.append(MenuEntry(("pages", i), entry, None))
    return found


def compiled_entries(group: Mapping[str, Any]) -> list[str | dict[str, Any]]:
    """A group's entries as the catalog holds them: one flat list, where an
    entry of a folder carries the folder's name and icon. So every reader of a
    group sees every page, and a folder none of whose entries a person may open
    is in no answer to them."""
    compiled: list[str | dict[str, Any]] = []
    for _, entry, folder in menu_entries(group):
        if folder is None:
            compiled.append(entry)
            continue
        named = {"name": folder["folder"]} | (
            {"icon": folder["icon"]} if "icon" in folder else {}
        )
        given = {"page": entry} if isinstance(entry, str) else entry
        compiled.append({**given, "folder": named})
    return compiled


def page_filters(
    document: dict[str, Any], shell_filters: Iterable[str]
) -> tuple[list[str], dict[str, dict[str, str]]]:
    """The names of the filters a page offers, every shell filter when it lists
    none, and how it shows the ones it says more about: {"show": "always"} or
    {"needed": "one"}. A needed filter is always shown, so needed stands alone."""
    names: list[str] = []
    options: dict[str, dict[str, str]] = {}
    for entry in document.get("filters", shell_filters):
        if isinstance(entry, str):
            names.append(entry)
            continue
        names.append(entry["name"])
        if "needed" in entry:
            options[entry["name"]] = {"needed": entry["needed"]}
        elif "show" in entry:
            options[entry["name"]] = {"show": entry["show"]}
    return names, options


def parent_page(name: str, names: Collection[str]) -> str | None:
    """The page whose folder holds the page name: management/profit holds
    management/profit/by-market."""
    parent = name.rpartition("/")[0]
    return parent if parent and parent in names else None


def page_parameter(name: str, names: Collection[str]) -> str | None:
    """The entity parameter a page is read for: its own, as partners/[partner]
    names partner, or, for a sub page, its parent's, so partners/[partner]/usage
    is read for the same partner."""
    parent = parent_page(name, names)
    return entity_parameter(name) or (entity_parameter(parent) if parent else None)


def load_pages(root: Path) -> tuple[Page, ...]:
    documents: dict[str, dict[str, Any]] = {}
    for path in sorted(definition_inputs(root, "pages")):
        relative = path.relative_to(root).as_posix()
        document = parse_yaml(relative, path.read_text())
        validate(relative, document, "page")
        take_live(document)
        name = path.relative_to(root / "pages").with_suffix("").as_posix()
        if name in RESERVED_PAGES:
            raise ProjectError(
                f"{relative}: {name} is a name of the core's own previews; "
                f"rename the file, such as to pages/{name.lstrip('_')}.yml"
            )
        documents[name] = document
    return pages_of(documents)


def pages_of(documents: Mapping[str, dict[str, Any]]) -> tuple[Page, ...]:
    """The pages of these documents, each under its path below pages/."""
    return tuple(
        Page(
            name,
            document["page"],
            document.get("kind", "dashboard"),
            page_parameter(name, documents),
            document,
            parent_page(name, documents),
            tuple(f"{name}/{stem}" for stem in document.get("subpages", [])),
        )
        for name, document in sorted(documents.items())
    )


def link_keys(document: Mapping[str, Any]) -> Iterable[tuple[str, str]]:
    """Each field of a page file whose value goes into the address of the page a
    row, a column or a map's point opens, with that page. A column's bare field is
    one of the rows' model. A script's own key, in a custom block, is not in the
    file."""
    for section in document.get("sections") or ():
        for block in section.get("blocks") or ():
            table, chart = block.get("table"), block.get("map")
            if isinstance(table, dict):
                for each in split_tables(table):
                    if "link" in each and "rows" in each:
                        yield str(each["rows"]), str(each["link"])
                    model = str(each.get("rows")).rpartition(".")[0]
                    for column in each.get("columns") or ():
                        if isinstance(column, dict) and "link" in column:
                            key = str(column.get("key", column.get("dimension")))
                            if model and "." not in key:
                                key = f"{model}.{key}"
                            yield key, str(column["link"])
            if isinstance(chart, dict) and "link" in chart and "points" in chart:
                yield str(chart["points"]), str(chart["link"])


def _blocks(pages: Iterable[Page], name: str) -> Iterable[dict[str, Any]]:
    for page in pages:
        for section in page.document["sections"]:
            for block in section["blocks"]:
                if isinstance(block.get(name), dict):
                    yield block[name]


def entity_label(page: Page, pages: Collection[Page]) -> dict[str, Any] | None:
    """The display label of an entity page's entities, read where a block already
    names them, never stated a second time: the statement of the page or one of
    its tabs, else a table of those entities there, else the table or map that links
    to the page. `dataset` is the one that block names, or None."""
    if page.parameter is None:
        return None
    head = page.parent or page.path
    family = [each for each in pages if head in (each.path, each.parent)]
    paths = {each.path for each in family}
    named = [
        *_blocks(family, "statement"),
        *(
            table
            for block in _blocks(family, "table")
            for table in split_tables(block)
            if table["rows"].split(".")[-1] == page.parameter
        ),
        *(
            table
            for block in _blocks(pages, "table")
            for table in split_tables(block)
            if table.get("link") in paths
        ),
        *(chart for chart in _blocks(pages, "map") if chart.get("link") in paths),
    ]
    for inputs in named:
        if "label" in inputs:
            return {"dimension": inputs["label"], "dataset": inputs.get("dataset")}
    return None
