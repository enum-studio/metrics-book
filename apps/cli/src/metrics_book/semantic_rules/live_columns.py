"""What mb check refuses of a live column and of an app's view on a page, each
with what would pass."""

from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from difflib import get_close_matches
from pathlib import Path
from typing import Any, Final, NamedTuple

from metrics_book.output import codes
from metrics_book.project import ProjectError
from metrics_book.project.live_columns import is_live

# A mapping under one of these holds a project's own words, so its `from` is one.
OWN_WORDS = ("settings", "where", "about", "ignores", "segments")
# What mb build refuses too, so each reaches the reader with its own words.
LIVE_CODES: Final = (
    codes.APPS_UNKNOWN_APP,
    codes.APPS_UNKNOWN_PART,
    codes.APPS_UNKNOWN_COLUMN,
    codes.APPS_PROVIDES_KEY,
    codes.APPS_LIVE_NOT_SERVED,
    codes.APPS_LIVE_ORDER,
    codes.APPS_LIVE_REPEATED,
    codes.APPS_LIVE_SORT,
    codes.APPS_LIVE_NO_METRIC,
    codes.APPS_UNKNOWN_VIEW,
    codes.APPS_VIEW_ENTITY,
    codes.APPS_VIEW_LIMIT,
    codes.APPS_VIEW_TAKES,
    codes.APPS_MASKED_FILTER,
)
# A view is a frame of the app's own page, so a page stays light.
VIEWS_MOST: Final = 3


class LiveProblem(NamedTuple):
    where: tuple[str | int, ...]
    code: str
    value: object
    rule: str
    suggestion: str


def live_apps(home: Path) -> Mapping[str, Mapping[str, Any]] | None:
    """Each app's file by the app's name, or None where apps/ does not read: the
    apps check reports that file."""
    # app_files reads pages' rules, so it is imported when first asked.
    from metrics_book.project.app_files import load_app_files

    try:
        return {app.name: app.document for app in load_app_files(home)}
    except (ProjectError, OSError):
        return None


def _froms(
    value: object, where: tuple[str | int, ...] = ()
) -> Iterator[tuple[tuple[str | int, ...], object]]:
    """Each mapping of a page file that writes `from`, with its place."""
    if isinstance(value, list):
        for index, item in enumerate(value):
            yield from _froms(item, (*where, index))
    elif isinstance(value, dict):
        if "from" in value:
            yield where, value["from"]
        for key, item in value.items():
            if key not in OWN_WORDS:
                yield from _froms(item, (*where, key))


def written_elsewhere(value: object) -> list[LiveProblem]:
    """A `from` anywhere but in a table's columns: tiles, charts and the header
    take no live value yet."""
    return [
        LiveProblem(
            (*where, "from"),
            codes.APPS_LIVE_NOT_SERVED,
            named,
            "Only a table's columns take a value from an app; a tile, a chart or "
            "the header is not served yet",
            "Move it to a table's columns, after the table's own, or remove it",
        )
        for where, named in _froms(value)
        if not (
            len(where) == 7
            and (where[0], where[2], where[4], where[5])
            == ("sections", "blocks", "table", "columns")
        )
    ]


def _tables(value: object) -> Iterator[tuple[tuple[str | int, ...], dict[str, Any]]]:
    if not isinstance(value, dict) or not isinstance(value.get("sections"), list):
        return
    for i, section in enumerate(value["sections"]):
        blocks = section.get("blocks") if isinstance(section, dict) else None
        for j, block in enumerate(blocks if isinstance(blocks, list) else []):
            table = block.get("table") if isinstance(block, dict) else None
            if isinstance(table, dict) and isinstance(table.get("columns"), list):
                yield ("sections", i, "blocks", j, "table"), table


def _near(value: str, choices: Collection[str], otherwise: str) -> str:
    return next(
        iter(get_close_matches(value, sorted(choices), n=1, cutoff=0)), otherwise
    )


def _declared(
    where: tuple[str | int, ...],
    source: str,
    column: str,
    rows: object,
    apps: Mapping[str, Mapping[str, Any]],
    dimensions: Mapping[str, Sequence[str]],
) -> LiveProblem | None:
    """What the app's file says of one column: there, and keyed by these rows."""
    app, _, part = source.partition(".")
    if app not in apps:
        return LiveProblem(
            (*where, "from"),
            codes.APPS_UNKNOWN_APP,
            app,
            "A live column's from names an app in apps/ and a part it provides",
            _near(app, apps, "Add apps/<name>.yml before naming it here"),
        )
    provides = apps[app].get("provides", {})
    if part not in provides:
        return LiveProblem(
            (*where, "from"),
            codes.APPS_UNKNOWN_PART,
            part,
            f"The part is one under provides in apps/{app}.yml",
            _near(part, provides, f"Declare provides.{part} in apps/{app}.yml"),
        )
    declared = provides[part]
    if column not in declared["columns"]:
        return LiveProblem(
            (*where, "column"),
            codes.APPS_UNKNOWN_COLUMN,
            column,
            f"The column is one of provides.{part}.columns in apps/{app}.yml",
            _near(column, declared["columns"], ""),
        )
    by = declared.get("by")
    held = dimensions.get(rows, []) if isinstance(rows, str) else []
    if by is None:
        return LiveProblem(
            (*where, "from"),
            codes.APPS_PROVIDES_KEY,
            source,
            f"A table's column is matched on the rows' key, and provides.{part} "
            f"in apps/{app}.yml names none in by",
            f"Add by: {rows} to provides.{part}, if the app answers by that key",
        )
    if by != rows and list(held) != [by]:
        return LiveProblem(
            (*where, "from"),
            codes.APPS_PROVIDES_KEY,
            source,
            f"{source} is answered by {by}, so the table's rows are {by}",
            f"Set rows: {by}, or remove the columns of {source}",
        )
    return None


def table_live_problems(
    value: object,
    home: Path,
    metrics: Collection[str],
    dimensions: Mapping[str, Sequence[str]],
) -> list[LiveProblem]:
    """Every rule of the tables that write a live column."""
    found: list[LiveProblem] = []
    apps: Mapping[str, Mapping[str, Any]] | None = None
    read = False
    for at, table in _tables(value):
        columns = table["columns"]
        live = [k for k, column in enumerate(columns) if is_live(column)]
        if not live:
            continue
        rows = table.get("rows")
        unserved = [key for key in ("draw",) if key in table]
        if isinstance(rows, list):
            unserved.append("rows")
        for key in unserved:
            found.append(
                LiveProblem(
                    (*at, key),
                    codes.APPS_LIVE_NOT_SERVED,
                    key,
                    "A live column on a table that is drawn, or splits its rows, "
                    "is not served yet",
                    f"Remove {'the list of rows' if key == 'rows' else key}, or "
                    "the columns with from",
                )
            )
        if late := [k for k in range(live[0], len(columns)) if k not in live]:
            found.append(
                LiveProblem(
                    (*at, "columns", live[0]),
                    codes.APPS_LIVE_ORDER,
                    columns[live[0]]["from"],
                    "Columns with from stand after the table's own columns",
                    f"Move the {len(late)} column(s) after it above it",
                )
            )
        own = [column for k, column in enumerate(columns) if k not in live]
        if not any(
            (isinstance(column, str) and column in metrics)
            or (isinstance(column, dict) and "metric" in column)
            for column in own
        ):
            found.append(
                LiveProblem(
                    (*at, "columns"),
                    codes.APPS_LIVE_NO_METRIC,
                    rows if isinstance(rows, str) else None,
                    "A table has a metric column of its own: it is read first and "
                    "stands without the app",
                    "Add a metric before the columns with from",
                )
            )
        seen: set[tuple[str, str]] = set()
        names: set[str] = set()
        for k in live:
            where = (*at, "columns", k)
            source, column = columns[k].get("from"), columns[k].get("column")
            if not isinstance(source, str) or not isinstance(column, str):
                continue  # the schema refuses it
            part = source.partition(".")[2]
            names |= {source, column, f"{source}.{column}", f"{part}.{column}"}
            if (source, column) in seen:
                found.append(
                    LiveProblem(
                        where,
                        codes.APPS_LIVE_REPEATED,
                        f"{source}.{column}",
                        "A table takes a column from an app once",
                        f"Remove the second {column} of {source}",
                    )
                )
            seen.add((source, column))
            if not read:
                apps, read = live_apps(home), True
            if (
                apps is not None
                and isinstance(rows, str)
                and (
                    problem := _declared(where, source, column, rows, apps, dimensions)
                )
            ):
                found.append(problem)
        sort = table.get("sort")
        if isinstance(sort, str) and sort in names - _own_names(table, own):
            found.append(
                LiveProblem(
                    (*at, "sort"),
                    codes.APPS_LIVE_SORT,
                    sort,
                    "A table is not sorted by a column from an app: only the rows "
                    "on the screen have been asked about",
                    "Remove sort, or load the app's data with a feed or a pipeline "
                    "and sort by its metric",
                )
            )
    return found


def _own_names(table: Mapping[str, Any], own: Sequence[object]) -> set[str]:
    """What `sort` may name without meaning a live column."""
    named = {table.get("rows"), table.get("label")}
    for column in own:
        if isinstance(column, str):
            named.add(column)
        elif isinstance(column, dict):
            named |= {column.get(key) for key in ("metric", "dimension", "label")}
    return {name for name in named if isinstance(name, str)}


def drop_live_sort(value: object, problems: Sequence[LiveProblem]) -> None:
    """A refused sort is said once: the table rules do not see it again."""
    for at, table in _tables(value):
        if any(
            p.code == codes.APPS_LIVE_SORT and p.where == (*at, "sort")
            for p in problems
        ):
            table.pop("sort")
            table.pop("direction", None)


def _views(value: object) -> Iterator[tuple[tuple[str | int, ...], str]]:
    """Each `app` block of a page, by the place of its `view`."""
    if not isinstance(value, dict) or not isinstance(value.get("sections"), list):
        return
    for i, section in enumerate(value["sections"]):
        blocks = section.get("blocks") if isinstance(section, dict) else None
        for j, block in enumerate(blocks if isinstance(blocks, list) else []):
            entry = block.get("app") if isinstance(block, dict) else None
            if isinstance(entry, dict) and isinstance(entry.get("view"), str):
                yield ("sections", i, "blocks", j, "app", "view"), entry["view"]


def view_problems(
    value: object,
    home: Path,
    entities: Collection[str],
    filters: Mapping[str, str],
    tags: Callable[[str], set[str]],
) -> list[LiveProblem]:
    """Every rule of a page's `app` blocks. `entities` is the dimension this
    page is one entity of, none for another page; `filters` the dimension of
    each dimension filter the page has; `tags` a dimension's policy tags."""
    found: list[LiveProblem] = []
    written = list(_views(value))
    if not written:
        return found
    if len(written) > VIEWS_MOST:
        found.append(
            LiveProblem(
                written[VIEWS_MOST][0],
                codes.APPS_VIEW_LIMIT,
                len(written),
                f"A page holds at most {VIEWS_MOST} views: each is a page of its own",
                "Move a view to a sub page, or make the app's screen hold them",
            )
        )
    apps = live_apps(home)
    if apps is None:
        return found
    taken_names = ["period", *filters]
    for where, source in written:
        app, _, name = source.partition(".")
        if app not in apps:
            found.append(
                LiveProblem(
                    where,
                    codes.APPS_UNKNOWN_APP,
                    app,
                    "A view names an app in apps/ and a view it declares",
                    _near(app, apps, "Add apps/<name>.yml before naming it here"),
                )
            )
            continue
        views = apps[app].get("views", {})
        if name not in views:
            found.append(
                LiveProblem(
                    where,
                    codes.APPS_UNKNOWN_VIEW,
                    name,
                    f"The view is one under views in apps/{app}.yml",
                    _near(name, views, f"Declare views.{name} in apps/{app}.yml"),
                )
            )
            continue
        view = views[name]
        entity = view.get("entity")
        if entity is not None and entity not in entities:
            key = entity.rpartition(".")[2]
            found.append(
                LiveProblem(
                    where,
                    codes.APPS_VIEW_ENTITY,
                    source,
                    f"{source} shows one {entity}, so it stands on that entity's page",
                    f"Move it to the page of pages/.../[{key}].yml, or remove "
                    f"entity from views.{name} in apps/{app}.yml",
                )
            )
        for taken in view.get("takes", ()):
            if taken == "period":
                continue
            if taken not in filters:
                found.append(
                    LiveProblem(
                        where,
                        codes.APPS_VIEW_TAKES,
                        taken,
                        f"views.{name}.takes in apps/{app}.yml holds period or the "
                        "name of a dimension filter this page has, never compare "
                        "or currency",
                        _near(taken, taken_names, "period"),
                    )
                )
                continue
            if masked := tags(filters[taken]) - set(view.get("unmask", ())):
                listed = ", ".join(sorted(masked))
                found.append(
                    LiveProblem(
                        where,
                        codes.APPS_MASKED_FILTER,
                        filters[taken],
                        f"The filter {taken} holds a column tagged {listed}, and "
                        "its chosen values would leave for the app",
                        f"Remove {taken} from views.{name}.takes, or add unmask: "
                        f"[{listed}] so the person's own right decides",
                    )
                )
    return found
