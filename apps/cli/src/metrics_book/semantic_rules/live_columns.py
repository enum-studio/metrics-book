"""What mb check refuses of a live column, a live figure, an app's view on a page
and what a table's row opens or runs in an app, each with what would pass."""

import re
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from difflib import get_close_matches
from pathlib import Path
from typing import Any, Final, NamedTuple

from metrics_book.output import codes
from metrics_book.project import ProjectError
from metrics_book.project.live_columns import TAKES, is_live
from metrics_book.semantic_rules.aml import AmlField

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
    codes.APPS_UNKNOWN_OPEN,
    codes.APPS_OPEN_ENTITY,
    codes.APPS_OPEN_KEY,
    codes.APPS_OPEN_CONFLICT,
    codes.PAGES_APP_ACTION,
)
# A view is a frame of the app's own page, so a page stays light.
VIEWS_MOST: Final = 3
# Where an action on an app's operation does work, for whoever put it elsewhere.
WHERE_IT_WORKS: Final = (
    "a page's table whose rows are the operation's entity offers it, the app's own "
    "page calls mb.action, and `mb actions run` works"
)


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
    """A `from` anywhere but in a table's columns or a tile block's metrics:
    charts and the header take no live value yet."""
    return [
        LiveProblem(
            (*where, "from"),
            codes.APPS_LIVE_NOT_SERVED,
            named,
            "Only a table's columns and a kpi_tiles block's metrics take a value "
            "from an app; a chart or the header is not served yet",
            "Move it after a table's columns or a kpi_tiles block's metrics, or "
            "remove it",
        )
        for where, named in _froms(value)
        if not (
            len(where) == 7
            and (where[0], where[2]) == ("sections", "blocks")
            and (where[4], where[5]) in TAKES
        )
    ]


def _blocks(
    value: object, kind: str, listed: str
) -> Iterator[tuple[tuple[str | int, ...], dict[str, Any]]]:
    """Each block of this kind that lists `listed`, with its place."""
    if not isinstance(value, dict) or not isinstance(value.get("sections"), list):
        return
    for i, section in enumerate(value["sections"]):
        blocks = section.get("blocks") if isinstance(section, dict) else None
        for j, block in enumerate(blocks if isinstance(blocks, list) else []):
            inputs = block.get(kind) if isinstance(block, dict) else None
            if isinstance(inputs, dict) and isinstance(inputs.get(listed), list):
                yield ("sections", i, "blocks", j, kind), inputs


def _near(value: str, choices: Collection[str], otherwise: str) -> str:
    return next(
        iter(get_close_matches(value, sorted(choices), n=1, cutoff=0)), otherwise
    )


def _declared(
    where: tuple[str | int, ...],
    source: str,
    column: str,
    apps: Mapping[str, Mapping[str, Any]],
) -> LiveProblem | Mapping[str, Any]:
    """The part the app's file declares with this column, or what is missing."""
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
    declared: Mapping[str, Any] = provides[part]
    if column not in declared["columns"]:
        return LiveProblem(
            (*where, "column"),
            codes.APPS_UNKNOWN_COLUMN,
            column,
            f"The column is one of provides.{part}.columns in apps/{app}.yml",
            _near(column, declared["columns"], ""),
        )
    return declared


def _row_key(
    where: tuple[str | int, ...],
    source: str,
    by: str | None,
    rows: str,
    dimensions: Mapping[str, Sequence[str]],
) -> LiveProblem | None:
    """A table's column is matched on the key its rows are."""
    app, _, part = source.partition(".")
    if by is None:
        return LiveProblem(
            (*where, "from"),
            codes.APPS_PROVIDES_KEY,
            source,
            f"A table's column is matched on the rows' key, and provides.{part} "
            f"in apps/{app}.yml names none in by",
            f"Add by: {rows} to provides.{part}, if the app answers by that key",
        )
    if by != rows and list(dimensions.get(rows, [])) != [by]:
        return LiveProblem(
            (*where, "from"),
            codes.APPS_PROVIDES_KEY,
            source,
            f"{source} is answered by {by}, so the table's rows are {by}",
            f"Set rows: {by}, or remove the columns of {source}",
        )
    return None


def _tile_key(
    where: tuple[str | int, ...],
    source: str,
    by: str | None,
    entities: Collection[str],
) -> LiveProblem | None:
    """A tile has no rows: a part answered by a key asks with the open
    entity's, so it stands on that entity's page."""
    if by is None or by in entities:
        return None
    app, _, part = source.partition(".")
    return LiveProblem(
        (*where, "from"),
        codes.APPS_PROVIDES_KEY,
        source,
        f"{source} is answered by {by}, and only the page of one {by} has a key "
        "to ask it with",
        f"Move it to the page of pages/.../[{by.rpartition('.')[2]}].yml, or remove "
        f"by from provides.{part} in apps/{app}.yml if the app answers one figure",
    )


def _not_served(
    at: tuple[str | int, ...], kind: str, inputs: Mapping[str, Any]
) -> Iterator[LiveProblem]:
    """What a block that writes `from` may not be yet."""
    if kind == "table" and isinstance(inputs.get("rows"), list):
        yield LiveProblem(
            (*at, "rows"),
            codes.APPS_LIVE_NOT_SERVED,
            "rows",
            "A live column on a table that splits its rows is not served yet",
            "Remove the list of rows, or the columns with from",
        )
    if kind == "kpi_tiles" and "draw" in inputs:
        yield LiveProblem(
            (*at, "draw"),
            codes.APPS_LIVE_NOT_SERVED,
            "draw",
            "A live figure in drawn tiles is not served yet: a drawing gets live "
            "values with a table's rows",
            "Remove draw, or the metrics entries with from",
        )


def live_problems(
    value: object,
    home: Path,
    metrics: Collection[str],
    dimensions: Mapping[str, Sequence[str]],
    entities: Collection[str],
) -> list[LiveProblem]:
    """Every rule of the tables and tile blocks that write `from`. `entities`
    is the dimension this page is one entity of, none for another page."""
    found: list[LiveProblem] = []
    apps: Mapping[str, Mapping[str, Any]] | None = None
    read = False
    for kind, listed in TAKES:
        table = kind == "table"
        noun = "column" if table else "figure"
        holder = "table" if table else "kpi_tiles block"
        for at, inputs in _blocks(value, kind, listed):
            entries = inputs[listed]
            live = [k for k, entry in enumerate(entries) if is_live(entry)]
            if not live:
                continue
            rows = inputs.get("rows") if table else None
            found.extend(_not_served(at, kind, inputs))
            if late := [k for k in range(live[0], len(entries)) if k not in live]:
                found.append(
                    LiveProblem(
                        (*at, listed, live[0]),
                        codes.APPS_LIVE_ORDER,
                        entries[live[0]]["from"],
                        f"Entries with from stand after the {holder}'s own {listed}",
                        f"Move the {len(late)} {noun}(s) after it above it",
                    )
                )
            own = [entry for k, entry in enumerate(entries) if k not in live]
            if not any(
                (isinstance(entry, str) and entry in metrics)
                or (isinstance(entry, dict) and "metric" in entry)
                for entry in own
            ):
                found.append(
                    LiveProblem(
                        (*at, listed),
                        codes.APPS_LIVE_NO_METRIC,
                        rows if isinstance(rows, str) else None,
                        f"A {holder} has a metric {noun} of its own: it is read "
                        "first and stands without the app",
                        "Add a metric before the entries with from",
                    )
                )
            seen: set[tuple[str, str]] = set()
            names: set[str] = set()
            for k in live:
                where = (*at, listed, k)
                source, column = entries[k].get("from"), entries[k].get("column")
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
                            f"A {holder} takes a {noun} from an app once",
                            f"Remove the second {column} of {source}",
                        )
                    )
                seen.add((source, column))
                if not read:
                    apps, read = live_apps(home), True
                if apps is None or (table and not isinstance(rows, str)):
                    continue
                declared = _declared(where, source, column, apps)
                if isinstance(declared, LiveProblem):
                    found.append(declared)
                    continue
                by = declared.get("by")
                if problem := (
                    _row_key(where, source, by, str(rows), dimensions)
                    if table
                    else _tile_key(where, source, by, entities)
                ):
                    found.append(problem)
            sort = inputs.get("sort") if table else None
            if isinstance(sort, str) and sort in names - _own_names(inputs, own):
                found.append(
                    LiveProblem(
                        (*at, "sort"),
                        codes.APPS_LIVE_SORT,
                        sort,
                        "A table is not sorted by a column from an app: only the "
                        "rows on the screen have been asked about",
                        "Remove sort, or load the app's data with a feed or a "
                        "pipeline and sort by its metric",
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
    for at, table in _blocks(value, "table", "columns"):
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


def _tables(value: object) -> Iterator[tuple[tuple[str | int, ...], dict[str, Any]]]:
    """Each table block of a page that writes `open`, with its place."""
    if not isinstance(value, dict) or not isinstance(value.get("sections"), list):
        return
    for i, section in enumerate(value["sections"]):
        blocks = section.get("blocks") if isinstance(section, dict) else None
        for j, block in enumerate(blocks if isinstance(blocks, list) else []):
            inputs = block.get("table") if isinstance(block, dict) else None
            if isinstance(inputs, dict) and "open" in inputs:
                yield ("sections", i, "blocks", j, "table"), inputs


def open_problems(
    value: object, home: Path, dimensions: Mapping[str, Sequence[str]]
) -> list[LiveProblem]:
    """Every rule of a table's `open`: its row opens an entry of an app's `opens`
    by the row's key (D8), so the entry's `entity` is what the rows are."""
    found: list[LiveProblem] = []
    written = list(_tables(value))
    if not written:
        return found
    apps = live_apps(home)
    for at, inputs in written:
        where = (*at, "open")
        rows = inputs.get("rows")
        if isinstance(rows, list):
            found.append(
                LiveProblem(
                    where,
                    codes.APPS_OPEN_CONFLICT,
                    "rows",
                    "A table that splits its rows opens no app: its rows are not "
                    "always the entry's entity",
                    "Name one dimension in rows, or remove open",
                )
            )
            continue
        other = [key for key in ("link", "filter", "draw") if key in inputs]
        for key in other:
            found.append(
                LiveProblem(
                    where,
                    codes.APPS_OPEN_CONFLICT,
                    key,
                    "A drawing shows its own names, so a drawn table's rows open no app"
                    if key == "draw"
                    else "A press on a row's name does one thing",
                    f"Remove open, or remove {key}",
                )
            )
        named = inputs["open"]
        if other or apps is None or not isinstance(named, dict):
            continue
        app, name = named.get("app"), named.get("name")
        if not isinstance(app, str) or not isinstance(name, str):
            continue  # the schema refuses it
        if app not in apps:
            found.append(
                LiveProblem(
                    (*where, "app"),
                    codes.APPS_UNKNOWN_APP,
                    app,
                    "A table's open names an app in apps/ and an entry of its opens",
                    _near(app, apps, "Add apps/<name>.yml before naming it here"),
                )
            )
            continue
        opens = apps[app].get("opens", {})
        if name not in opens:
            found.append(
                LiveProblem(
                    (*where, "name"),
                    codes.APPS_UNKNOWN_OPEN,
                    name,
                    f"The entry is one under opens in apps/{app}.yml",
                    _near(name, opens, f"Declare opens.{name} in apps/{app}.yml"),
                )
            )
            continue
        if not isinstance(rows, str):
            continue  # the schema refuses it
        entry = opens[name]
        entity = entry.get("entity")
        if entity is None:
            found.append(
                LiveProblem(
                    (*where, "name"),
                    codes.APPS_OPEN_ENTITY,
                    name,
                    f"A row is opened by its key, and opens.{name} in "
                    f"apps/{app}.yml names no entity to say what that key is",
                    f"Add entity: <model>.<key> to opens.{name}, the rows' own key",
                )
            )
        elif entity != rows and list(dimensions.get(rows, [])) != [entity]:
            found.append(
                LiveProblem(
                    (*where, "name"),
                    codes.APPS_OPEN_ENTITY,
                    name,
                    f"opens.{name} opens one {entity}, so the table's rows are "
                    f"{entity}",
                    f"Set rows: {entity}, or remove open",
                )
            )
        if "{key}" not in entry["path"]:
            found.append(
                LiveProblem(
                    (*where, "name"),
                    codes.APPS_OPEN_KEY,
                    name,
                    f"A row's key stands in the path, and opens.{name} in "
                    f"apps/{app}.yml has no {{key}}",
                    f"Add {{key}} to the path of opens.{name}, or name another entry",
                )
            )
    return found


def row_action_problem(
    action: str,
    target: Mapping[str, Any],
    block: str,
    inputs: Mapping[str, Any],
    apps: Mapping[str, Mapping[str, Any]],
    dimensions: Mapping[str, Sequence[str]],
) -> tuple[str, str] | None:
    """The rule and the suggestion where this block may not offer an action on an
    app's operation. A table's row hands over its key, so the operation says with
    `entity` what that key is, and the rows are that (D5)."""
    app, operation = str(target["app"]), str(target.get("operation"))
    place = f"operations.{operation} in apps/{app}.yml"
    if block != "table" or "draw" in inputs:
        return (
            f"{action} is on an app's operation, and only a page's table that "
            "draws its own rows offers one",
            f"Remove {action} from actions: {WHERE_IT_WORKS}",
        )
    if app not in apps:
        return (
            f"apps/{app}.yml is missing or cannot be read, so nothing says what a "
            f"row's key is to {action}",
            f"Fix apps/{app}.yml, or remove {action} from actions",
        )
    operations = apps[app].get("operations", {})
    if operation not in operations:
        return (
            f"apps/{app}.yml has no operation {operation}, so nothing says what a "
            f"row's key is to {action}",
            f"Declare {place}, or remove {action} from actions",
        )
    entity = operations[operation].get("entity")
    if entity is None:
        return (
            f"{place} names no entity to say what a row's key is, so {action} is "
            "for the app's own page alone",
            f"Add entity: <model>.<key> to {place}, the rows' own key, or remove "
            f"{action} from actions",
        )
    return rows_problem(action, str(entity), inputs, dimensions)


def rows_problem(
    action: str,
    entity: str,
    inputs: Mapping[str, Any],
    dimensions: Mapping[str, Sequence[str]],
) -> tuple[str, str] | None:
    """The rule and the suggestion where a table's rows are not what an app's
    operation is about: a row's value of `rows` is what it sends."""
    rows = inputs.get("rows")
    if isinstance(rows, str) and (
        rows == entity or list(dimensions.get(rows, [])) == [entity]
    ):
        return None
    shown = rows if isinstance(rows, str) else "a list of dimensions"
    return (
        f"{action} is about one {entity}, and this table's rows are {shown}",
        f"Set rows: {entity}, or remove {action} from actions",
    )


def key_problem(
    action: str,
    entity: str,
    inputs: Mapping[str, Any],
    named: Mapping[str, Sequence[str]],
    fields: Mapping[str, AmlField],
) -> tuple[str, str] | None:
    """The rule and the suggestion where a table's key is not the primary key of
    the entity's model. A connection's action sends the row's key, which the api
    reads as a value of that primary key, whatever dimension `entity` names."""
    model = entity.partition(".")[0]
    keys = sorted(
        name for name, f in fields.items() if f.owner == model and f.primary_key
    )
    rows = inputs.get("rows")
    shown = rows if isinstance(rows, str) else "a list of dimensions"
    full = None
    if isinstance(rows, str):
        matches = [rows] if "." in rows else list(named.get(rows, []))
        full = matches[0] if len(matches) == 1 else None
    about = (
        f"{action} is about one {entity} and sends the row's key, and this table's "
        f"rows are {shown}"
    )
    if len(keys) > 1:
        return (
            f"{about}: {model} has more than one primary key, so none of them is "
            "the key",
            f"Declare one primary_key: true dimension in {model}, or remove {action} "
            "from actions",
        )
    key = keys[0] if keys else entity
    held = fields.get(full or "")
    # The api leaves a hidden dimension out of what a table reads by, so a hidden
    # primary key leaves the table keyed by `rows`, while a press is still read by it.
    hidden = bool(keys) and fields[key].hidden
    # The table reads its rows' primary key, except where it is keyed by `rows`:
    # for a link by another name, splits, a breakdown or a name without its model.
    if (
        held is not None
        and held.owner == model
        and (
            full == key
            or (keys and not hidden and rows == full and not _keyed_by_rows(inputs))
        )
    ):
        return None
    what = f"the primary key of {model}" if keys else "as it has no primary key"
    if hidden:
        return (
            f"{about}: the table's key must be {key}, {what}, which is hidden, so "
            "no table reads by it",
            f"Remove hidden: true from {key}, or remove {action} from actions",
        )
    return (
        f"{about}: the table's key must be {key}, {what}",
        f"Set rows: {key}, or remove {action} from actions",
    )


def _keyed_by_rows(inputs: Mapping[str, Any]) -> bool:
    """Whether a table reads its rows by `rows` and not by their primary key: it
    folds them out, or a link of the row opens a page by another name
    (`tableKeyed` in packages/charts/src/page-queries.ts)."""
    if "breakdown" in inputs:
        return True
    rows = str(inputs.get("rows"))
    links = [inputs.get("link")] + [
        column.get("link")
        for column in inputs.get("columns", [])
        if isinstance(column, Mapping)
        and column.get("key", column.get("dimension")) == rows
    ]
    named = rows.rsplit(".", 1)[-1]
    return any(
        parameter is not None and parameter[1] != named
        for link in links
        if isinstance(link, str)
        for parameter in [re.search(r"\[([^\]]+)\]", link)]
    )
