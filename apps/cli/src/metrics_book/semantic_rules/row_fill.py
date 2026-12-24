"""A table's `fill`: what an action's fields start from on the pressed row
(docs/specs/2026-12-23-apps-and-their-contracts.md, D5), for an action on an app's
operation or with a handler. Each field names one column, never matched by name,
and only a column that holds one plain value for the row. A tagged column fills
only where `fill_tags` answers every one of its tags."""

from collections.abc import Callable, Collection, Mapping, Sequence
from difflib import get_close_matches
from typing import Any, NamedTuple

from metrics_book.project.action_kinds import starts_from_nothing
from metrics_book.semantic_rules.aml import AmlBlock

# Where the refusal stands under `fill`, what it is about, the rule and the fix.
FillProblem = tuple[tuple[str, ...], str, str, str]


class Names(NamedTuple):
    """What a name in a table may stand for."""

    # Each metric's datasets.
    metric_datasets: Mapping[str, Collection[str]]
    # The `model.field` names a bare name of rows may stand for.
    rows_named: Mapping[str, Sequence[str]]


def names_of(blocks: Sequence[AmlBlock]) -> Names:
    metric_datasets: dict[str, set[str]] = {}
    rows_named: dict[str, list[str]] = {}
    for block in blocks:
        for field in block.fields:
            if field.kind == "dimension":
                rows_named.setdefault(field.name, []).append(
                    f"{field.owner}.{field.name}"
                )
            elif field.kind == "metric" and block.kind == "dataset":
                metric_datasets.setdefault(field.name, set()).add(block.name)
    return Names(metric_datasets, rows_named)


class Columns(NamedTuple):
    """What the check knows of the project's fields."""

    names: Names
    # Each metric's type in each of its datasets.
    metric_types: Mapping[tuple[str, str], str | None]
    # Each dimension's type, by `model.field`.
    dimension_types: Mapping[str, str | None]
    # Whether a row of the first model has one value of the second's fields.
    one_per_row: Callable[[str, str], bool]
    # The policy tags of a `model.field`, and of a dataset's metric.
    dimension_tags: Callable[[str], Collection[str]]
    metric_tags: Callable[[str, str], Collection[str]]
    # An app's operation, and the tags it lists under `unmask`.
    unmask: Callable[[str, str], Collection[str]]
    # Whether the app declares the operation with no `entity`, so no row offers it.
    unbound: Callable[[str, str], bool]


def fill_of(inputs: Mapping[Any, Any]) -> dict[str, dict[str, str]]:
    """A table's `fill`, by action, then field, each with the column as written. What
    has another shape is left out: the page's schema refuses it."""
    fill = inputs.get("fill")
    if not isinstance(fill, dict):
        return {}
    return {
        action: {
            field: column
            for field, column in fields.items()
            if isinstance(field, str) and isinstance(column, str)
        }
        for action, fields in fill.items()
        if isinstance(action, str) and isinstance(fields, dict)
    }


def qualified(inputs: Mapping[Any, Any], name: str, names: Names) -> str:
    """A field of the table as `model.field`: a bare name is one of the rows' model."""
    if "." in name:
        return name
    rows = str(inputs.get("rows"))
    model = names.rows_named.get(rows, [rows])[0].rpartition(".")[0]
    return f"{model}.{name}"


def columns_named(
    inputs: Mapping[Any, Any], ref: str, names: Names
) -> list[tuple[str, str, Mapping[str, Any]]]:
    """The table's columns that `fill` names with `ref`: what each is, the name it
    goes by and what it says."""

    def named(column: tuple[str, str, Mapping[str, Any]]) -> bool:
        shape, name, entry = column
        if shape != "metric":
            return name == ref
        dataset, dot, metric = ref.rpartition(".")
        own, held = _metric_of(name, entry, names)
        return metric == held and (not dot or dataset == own)

    listed = inputs.get("columns")
    columns = [
        _column(entry, names) for entry in (listed if isinstance(listed, list) else [])
    ]
    return [column for column in columns if named(column)]


def filled_dimensions(
    inputs: Mapping[Any, Any], ref: str, names: Names
) -> Collection[str]:
    """The dimensions, as `model.field`, whose value `ref` puts in a field. A name that
    is no column of the table is read as a dimension, and is refused as a column."""
    if not (columns := columns_named(inputs, ref, names)):
        return {qualified(inputs, ref, names)}
    return {
        qualified(inputs, name, names)
        for shape, name, _ in columns
        if shape == "dimension"
    }


def fill_tags(
    action: Mapping[str, Any], unmask: Callable[[str, str], Collection[str]]
) -> Collection[str]:
    """Which policy tags this action's fill may carry: those its app's operation
    lists under `unmask`. A handler's action takes none, whatever its own `unmask` says:
    a field's value is kept with the send and in backups for good, where one under
    `from_row` is deleted when the send ends."""
    target = action["target"]
    if "app" in target:
        return unmask(str(target["app"]), str(target.get("operation")))
    return ()


def _no_row(name: str, action: Mapping[str, Any], known: Columns) -> str | None:
    """Why no row offers this action, or None where one can."""
    if starts_from_nothing(action):
        return (
            f"{name} starts from nothing (does: create, or does: read without "
            "entity), so no row has fields to give it"
        )
    target = action["target"]
    if "app" not in target:
        return None
    app, operation = str(target["app"]), str(target.get("operation"))
    if not known.unbound(app, operation):
        return None
    return (
        f"operations.{operation} in apps/{app}.yml names no entity, so no row "
        f"offers {name}"
    )


def fill_problems(
    inputs: Mapping[str, Any],
    fillable: Mapping[str, Mapping[str, Any]],
    known: Columns,
) -> list[FillProblem]:
    if not (fill := fill_of(inputs)):
        return []
    rows = inputs.get("rows")
    if not isinstance(rows, str):
        return [
            (
                (),
                "fill",
                "A table whose rows are a list has no fill: it offers no action",
                "Remove fill, or give the table one dimension in rows",
            )
        ]
    found: list[FillProblem] = []
    offered = inputs.get("actions", [])
    for action, fields in fill.items():
        if action not in offered:
            found.append(
                (
                    (action,),
                    action,
                    f"fill names {action}, which this table's actions do not list",
                    f"Add {action} to actions, or remove it from fill",
                )
            )
            continue
        remove = f"Remove {action} from fill"
        if action not in fillable:
            found.append(
                (
                    (action,),
                    action,
                    f"{action} is neither an action on an app's operation nor one "
                    "with a handler, and only such an action's fields start from "
                    "a row",
                    remove,
                )
            )
            continue
        if why := _no_row(action, fillable[action], known):
            found.append(((action,), action, why, remove))
            continue
        declared = {
            field["name"]: field.get("type")
            for field in fillable[action].get("fields") or []
            if isinstance(field, dict) and "name" in field
        }
        for field, column in fields.items():
            if problem := _field_problem(
                action,
                fillable[action],
                field,
                column,
                declared,
                inputs,
                rows,
                known,
            ):
                found.append(((action, field), column, *problem))
    return found


def _live(ref: str) -> str:
    return f"{ref} is a live column, which an app answers, not the row"


def _field_problem(
    action: str,
    definition: Mapping[str, Any],
    field: str,
    ref: str,
    declared: Mapping[str, str | None],
    inputs: Mapping[str, Any],
    rows: str,
    known: Columns,
) -> tuple[str, str] | None:
    """The rule and the fix where this field cannot start from this column."""
    drop = f"Remove {field} from fill.{action}"
    if field not in declared:
        nearest = get_close_matches(field, list(declared), n=1, cutoff=0)
        return (
            f"actions/{action}.yml declares no field {field}",
            f"Use {nearest[0]}" if nearest else drop,
        )
    kind = declared[field]
    if kind == "bool":
        return (f"{field} is a bool, and a row never ticks a box", drop)
    if kind == "list":
        return (f"{field} is a list, and a column holds one value", drop)

    def in_full(name: str) -> str:
        return qualified(inputs, name, known.names)

    model = in_full("x").rpartition(".")[0]
    matches = columns_named(inputs, ref, known.names)
    or_drop = f"or {drop[0].lower()}{drop[1:]}"
    another = f"Name a plain metric or dimension column of this table, {or_drop}"
    if not matches:
        base, dot, last = ref.rpartition(".")
        if (
            dot
            and last == "change"
            and any(
                "change" in entry and name.endswith(base.rpartition(".")[2])
                for _, name, entry in (
                    _column(each, known.names) for each in inputs.get("columns", [])
                )
            )
        ):
            return (f"{ref} is a change column, which no field starts from", another)
        if in_full(ref) == in_full(rows):
            return (f"{ref} is the row's key, which the action sends already", drop)
        # The check has moved the table's live columns out of `columns` by now.
        if any(entry.get("column") == ref for entry in inputs.get("live") or ()):
            return (_live(ref), another)
        return (f"{ref} is no column of this table", another)
    if len(matches) > 1:
        return (f"{ref} names more than one column of this table", another)
    shape, name, entry = matches[0]
    if shape == "record":
        return (f"{ref} is a record column, which holds records, not a value", another)
    if shape == "live":
        return (_live(ref), another)
    if "where" in entry:
        return (f"{ref} is limited by where, so it is no plain column", another)
    if shape == "dimension" and in_full(name) == in_full(rows):
        return (f"{ref} is the row's key, which the action sends already", drop)
    segments = inputs.get("segments") or {}
    if segments:
        split = [value if key == "mine" else key for key, value in segments.items()]
        many = [
            each
            for each in ([name] if shape == "dimension" else split)
            if not known.one_per_row(model, in_full(each).rpartition(".")[0])
        ]
        if many:
            return (
                f"This table's segments give a row more than one value of {ref}: "
                f"{many[0]} has several values for one {rows}",
                another,
            )
    if kind == "number":
        if shape == "dimension":
            column_type = known.dimension_types.get(in_full(name))
        else:
            column_type = known.metric_types.get(_metric_of(name, entry, known.names))
        if column_type != "number":
            return (
                f"{field} is a number, and {ref} is not numeric",
                f"Name a numeric column, {or_drop}",
            )
    carried = set(
        known.dimension_tags(in_full(name))
        if shape == "dimension"
        else known.metric_tags(*_metric_of(name, entry, known.names))
    )
    if carried - set(fill_tags(definition, known.unmask)):
        tags = ", ".join(sorted(carried))
        target = definition["target"]
        if "app" not in target:
            # from_row takes dimensions of the entity's own model alone.
            listable = (
                shape == "dimension" and in_full(name).rpartition(".")[0] == model
            )
            return (
                f"{ref} is tagged {tags}, and a filled value is kept with the send and "
                "in backups for good",
                f"List it under from_row instead, with unmask: [{tags}] in "
                f"actions/{action}.yml, {or_drop}"
                if listable
                else f"Name a column with no policy tag, {or_drop}",
            )
        app, operation = str(target["app"]), str(target.get("operation"))
        return (
            f"{ref} is tagged {tags}, and its value would leave for the app",
            f"Add unmask: [{tags}] to operations.{operation} in apps/{app}.yml "
            f"so the person's own right decides, {or_drop}",
        )
    return None


def _metric_of(name: str, entry: Mapping[str, Any], names: Names) -> tuple[str, str]:
    """A metric column's own dataset, and its name."""
    dataset, _, metric = name.rpartition(".")
    holders = names.metric_datasets.get(metric, ())
    return (dataset or str(entry.get("dataset") or min(holders, default="")), metric)


def _column(entry: object, names: Names) -> tuple[str, str, Mapping[str, Any]]:
    """What a page's column is, the name it goes by and what it says."""
    if isinstance(entry, str):
        dataset, dot, name = entry.rpartition(".")
        holders = names.metric_datasets.get(name)
        metric = holders is not None and (not dot or dataset in holders)
        return ("metric" if metric else "dimension", entry, {})
    if not isinstance(entry, dict):
        return ("unknown", "", {})
    if "from" in entry:
        return ("live", str(entry.get("column")), entry)
    for shape in ("metric", "dimension", "record"):
        if shape in entry:
            return (shape, str(entry[shape]), entry)
    return ("unknown", "", entry)
