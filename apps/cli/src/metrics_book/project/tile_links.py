"""A tile's `link`: the page its number opens, with the same group as the number.

`mb check` refuses a link it cannot keep to that group, and `mb build` writes
what the browser needs into the tile, so the browser guesses nothing: the page,
its title, and every filter the page lists, each with the values the tile's
`where` promises it (none for the others), plus the filter that takes an entity
page's key. The browser writes each of them into the address (tile-link.ts).
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from difflib import get_close_matches
from typing import Any

from metrics_book.output import codes
from metrics_book.project.pages import page_filters, reserved_path


@dataclass(frozen=True)
class LinkProblem:
    """Why a tile's link is refused; `at` is below the tile's entry."""

    at: tuple[str | int, ...]
    code: str
    value: object
    rule: str
    suggestion: str


@dataclass(frozen=True)
class Where:
    """One `where` of the tile: its breakdown name, the field it resolves to,
    and the values it keeps."""

    name: str
    field: str
    values: Sequence[Any]


@dataclass(frozen=True)
class TileLink:
    page: str
    title: str
    filters: dict[str, list[str]]
    entity: str | None = None

    def compiled(self) -> dict[str, Any]:
        return {
            "page": self.page,
            "title": self.title,
            "filters": self.filters,
            **({"entity": self.entity} if self.entity is not None else {}),
        }


def same_field(one: str, other: str) -> bool:
    """Whether two dimensions are one field: equal when both name their model,
    else by the field's own name."""
    if "." in one and "." in other:
        return one == other
    return one.rpartition(".")[2] == other.rpartition(".")[2]


def as_text(value: Any) -> str:
    """A value as the address holds it, as the browser's String() writes it."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def reads_every_date(document: Mapping[str, Any]) -> bool:
    """Whether a block of the page reads without the page's period."""
    return any(
        isinstance(inputs, dict) and inputs.get("period") is False
        for section in document.get("sections", [])
        for block in section.get("blocks", [])
        for inputs in block.values()
    )


def tile_link(
    link: str,
    *,
    source: str,
    pages: Mapping[str, Mapping[str, Any]],
    shell_filters: Sequence[Mapping[str, Any]],
    where: Sequence[Where],
    dated: bool,
    every_date: bool,
    entity_field: str | None,
    drawn: bool,
) -> TileLink | list[LinkProblem]:
    """The link a tile on page `source` writes, or why it cannot keep to the
    number's group. `pages` holds each page's document by path; `entity_field`
    is the source page's parameter as `model.field`; `every_date` says the tile
    reads without the period (`period: false`)."""
    at = ("link",)
    if drawn:
        return [
            LinkProblem(
                at,
                codes.PAGES_LINK_DRAW,
                link,
                "A drawn block's script decides what a press does, so its "
                "tiles take no link",
                "Remove link, or remove draw",
            )
        ]
    if "[" in link:
        return [
            LinkProblem(
                at,
                codes.PAGES_LINK_PARAMETER,
                link,
                "A tile's link opens a page with no entity parameter: a tile "
                "holds no row to name the entity",
                "Link to the page that lists the entities",
            )
        ]
    if reserved_path(link):
        return [
            LinkProblem(
                at,
                codes.PAGES_RESERVED_PATH,
                link,
                "The paths book, book/areas/<area>, guides and help/<guide> are "
                "the app's own: the Metrics Book and Guides",
                "Link to a page of the project",
            )
        ]
    if link == source:
        return [
            LinkProblem(
                at,
                codes.PAGES_LINK_SELF,
                link,
                "A tile's link opens another page: this page already shows the number",
                "Link to the page that lists what the number counts",
            )
        ]
    if link not in pages:
        nearest = get_close_matches(link, sorted(pages), n=1, cutoff=0)
        return [
            LinkProblem(
                at,
                codes.PAGES_UNKNOWN_PAGE,
                link,
                "A tile's link is a page of the project",
                nearest[0] if nearest else "Add the page under pages/",
            )
        ]
    names = [str(each["name"]) for each in shell_filters]
    kinds = {
        str(each["name"]): "dimension" if "dimension" in each else each.get("kind")
        for each in shell_filters
    }
    fields = {
        str(each["name"]): str(each["dimension"])
        for each in shell_filters
        if "dimension" in each
    }
    document = pages[link]
    listed, options = page_filters(dict(document), names)
    listed = [name for name in listed if name in kinds]
    shown, _ = page_filters(dict(pages[source]), names) if source in pages else ([], {})
    dimensions = [name for name in listed if name in fields]
    single = {str(each["name"]) for each in shell_filters if each.get("pick") == "one"}
    problems: list[LinkProblem] = []
    # A page that lists no period filter still follows the default period.
    if every_date and not reads_every_date(document):
        problems.append(
            LinkProblem(
                at,
                codes.PAGES_LINK_PERIOD_DIFFERS,
                link,
                "A tile with period: false counts every date, so the page it "
                "opens has a block that reads every date too",
                f"Give the list in pages/{link}.yml period: false, or remove "
                "period: false from the tiles",
            )
        )
    if dated and not every_date and not any(kinds[name] == "period" for name in listed):
        problems.append(
            LinkProblem(
                at,
                codes.PAGES_LINK_PERIOD_MISSING,
                link,
                "A dated number opens a page that reads the same period: the "
                "page lists a period filter",
                f"Add the period filter to filters in pages/{link}.yml",
            )
        )

    def one_filter(on: str, place: tuple[str | int, ...], what: str) -> str | None:
        found = [name for name in dimensions if same_field(fields[name], on)]
        if len(found) == 1:
            return found[0]
        if found:
            problems.append(
                LinkProblem(
                    place,
                    codes.PAGES_LINK_FIELD_REPEATED,
                    ", ".join(found),
                    f"The page a tile opens lists one filter on {on}, so the "
                    f"{what} has one place to go",
                    f"Keep one of {', '.join(found)} in pages/{link}.yml",
                )
            )
            return None
        offered = sorted(name for name, each in fields.items() if same_field(each, on))
        problems.append(
            LinkProblem(
                place,
                codes.PAGES_LINK_FILTER_MISSING,
                on,
                f"The page a tile opens lists a filter on {on}, so it shows the "
                f"same group as the number: the {what} is part of it",
                (
                    f"Add {offered[0]} to filters in pages/{link}.yml"
                    if offered
                    else f"Add a filter on {on} to shell.yml and to pages/{link}.yml"
                ),
            )
        )
        return None

    promised: dict[str, list[str]] = {}
    for each in where:
        place = ("where", each.name)
        name = one_filter(each.field, place, "tile's where")
        if name is None:
            continue
        values = [as_text(value) for value in each.values]
        kept = promised.get(name)
        promised[name] = values if kept is None else [v for v in kept if v in values]
        if options.get(name, {}).get("needed") == "one" and len(values) > 1:
            problems.append(
                LinkProblem(
                    place,
                    codes.PAGES_LINK_NEEDED_ONE,
                    each.name,
                    f"pages/{link}.yml needs one value of {name}, and the "
                    "tile's where keeps several",
                    f"Keep one value in where, or link to a page that takes "
                    f"several {name}",
                )
            )
        elif name in single and len(values) > 1:
            problems.append(
                LinkProblem(
                    place,
                    codes.PAGES_FILTER_CONFLICT,
                    each.name,
                    f"shell.yml lets a reader pick one value of {name}, and the "
                    "tile's where keeps several",
                    f"Keep one value in where, or remove pick: one from {name} "
                    "in shell.yml",
                )
            )
    entity = (
        None
        if entity_field is None
        else one_filter(entity_field, at, "entity this page is read for")
    )
    carried = {fields[name] for name in shown if name in fields}
    for name in listed:
        if "needed" not in options.get(name, {}):
            continue
        if (
            name in promised
            or name == entity
            or any(same_field(fields[name], each) for each in carried)
        ):
            continue
        problems.append(
            LinkProblem(
                at,
                codes.PAGES_LINK_NEEDED_OPEN,
                name,
                f"pages/{link}.yml reads nothing until {name} has a value, and "
                "neither the tile's where nor this page's filters give one",
                f"Limit the tile by {name} with where, list {name} on this page, "
                f"or remove needed from {name} in pages/{link}.yml",
            )
        )
    if problems:
        return problems
    return TileLink(
        link,
        str(document.get("page", link)),
        {name: promised.get(name, []) for name in listed},
        entity,
    )
