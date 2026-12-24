"""A table's `fill`: what an action's fields start from on the pressed row
(docs/specs/2026-12-23-apps-and-their-contracts.md, D5), for an action on an app's
operation or with a handler. Each field names one column, never matched by name,
and only a column that holds one plain value for the row. A tagged column fills
only where `fill_tags` answers every one of its tags."""

from collections.abc import Callable, Collection, Mapping, Sequence
from difflib import get_close_matches
from typing import Any, NamedTuple

from metrics_book.project.action_kinds import starts_from_nothing

# Where the refusal stands under `fill`, what it is about, the rule and the fix.
FillProblem = tuple[tuple[str, ...], str, str, str]


class Columns(NamedTuple):
    """What the check knows of the project's fields."""

    # Each metric's datasets, and its type in each.
    metric_datasets: Mapping[str, Collection[str]]
    metric_types: Mapping[tuple[str, str], str | None]
    # Each dimension's type, by `model.field`.
    dimension_types: Mapping[str, str | None]
    # The `model.field` names a bare name of rows may stand for.
    rows_named: Mapping[str, Sequence[str]]
    # Whether a row of the first model has one value of the second's fields.
    one_per_row: Callable[[str, str], bool]
    # The policy tags of a `model.field`, and of a dataset's metric.
    dimension_tags: Callable[[str], Collection[str]]
    metric_tags: Callable[[str, str], Collection[str]]
    # An app's operation, and the tags it lists under `unmask`.
    unmask: Callable[[str, str], Collection[str]]
    # Whether the app declares the operation with no `entity`, so no row offers it.
    unbound: Callable[[str, str], bool]


def fill_tags(
    action: Mapping[str, Any], unmask: Callable[[str, str], Collection[str]]
) -> Collection[str]:
    """Which policy tags this action's fill may carry: those its app's operation
    lists under `unmask`. A handler's action takes them from its own `unmask`, a
    key no action file may have yet, so it is none."""
    target = action["target"]
    if "app" in target:
        return unmask(str(target["app"]), str(target.get("operation")))
    named = action.get("unmask")
    return named if isinstance(named, list) else []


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
    fill = inputs.get("fill")
    if not isinstance(fill, dict):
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

    full = known.rows_named.get(rows, [rows])
    model = full[0].rpartition(".")[0]

    def qualified(name: str) -> str:
        return name if "." in name else f"{model}.{name}"

    columns = [_column(entry, known) for entry in inputs.get("columns", [])]

    def metric_of(name: str, entry: Mapping[str, Any]) -> tuple[str, str]:
        """A metric column's own dataset, and its name."""
        dataset, _, metric = name.rpartition(".")
        holders = known.metric_datasets.get(metric, ())
        return (
            dataset or str(entry.get("dataset") or min(holders, default="")),
            metric,
        )

    def names(column: tuple[str, str, Mapping[str, Any]]) -> bool:
        shape, name, entry = column
        if shape != "metric":
            return name == ref
        dataset, dot, metric = ref.rpartition(".")
        own, held = metric_of(name, entry)
        return metric == held and (not dot or dataset == own)

    matches = [column for column in columns if names(column)]
    or_drop = f"or {drop[0].lower()}{drop[1:]}"
    another = f"Name a plain metric or dimension column of this table, {or_drop}"
    if not matches:
        base, dot, last = ref.rpartition(".")
        if (
            dot
            and last == "change"
            and any(
                "change" in entry and name.endswith(base.rpartition(".")[2])
                for _, name, entry in columns
            )
        ):
            return (f"{ref} is a change column, which no field starts from", another)
        if qualified(ref) == qualified(rows):
            return (f"{ref} is the row's key, which the action sends already", drop)
        return (f"{ref} is no column of this table", another)
    if len(matches) > 1:
        return (f"{ref} names more than one column of this table", another)
    shape, name, entry = matches[0]
    if shape == "record":
        return (f"{ref} is a record column, which holds records, not a value", another)
    if shape == "live":
        return (f"{ref} is a live column, which an app answers, not the row", another)
    if "where" in entry:
        return (f"{ref} is limited by where, so it is no plain column", another)
    if shape == "dimension" and qualified(name) == qualified(rows):
        return (f"{ref} is the row's key, which the action sends already", drop)
    segments = inputs.get("segments") or {}
    if segments:
        split = [value if key == "mine" else key for key, value in segments.items()]
        many = [
            each
            for each in ([name] if shape == "dimension" else split)
            if not known.one_per_row(model, qualified(each).rpartition(".")[0])
        ]
        if many:
            return (
                f"This table's segments give a row more than one value of {ref}: "
                f"{many[0]} has several values for one {rows}",
                another,
            )
    if kind == "number":
        if shape == "dimension":
            column_type = known.dimension_types.get(qualified(name))
        else:
            column_type = known.metric_types.get(metric_of(name, entry))
        if column_type != "number":
            return (
                f"{field} is a number, and {ref} is not numeric",
                f"Name a numeric column, {or_drop}",
            )
    carried = set(
        known.dimension_tags(qualified(name))
        if shape == "dimension"
        else known.metric_tags(*metric_of(name, entry))
    )
    if carried - set(fill_tags(definition, known.unmask)):
        tags = ", ".join(sorted(carried))
        target = definition["target"]
        if "app" not in target:
            return (
                f"{ref} is tagged {tags}, and {action} names no tags its fields may "
                "start from",
                f"Name a column with no policy tag, {or_drop}",
            )
        app, operation = str(target["app"]), str(target.get("operation"))
        return (
            f"{ref} is tagged {tags}, and its value would leave for the app",
            f"Add unmask: [{tags}] to operations.{operation} in apps/{app}.yml "
            f"so the person's own right decides, {or_drop}",
        )
    return None


def _column(entry: object, known: Columns) -> tuple[str, str, Mapping[str, Any]]:
    """What a page's column is, the name it goes by and what it says."""
    if isinstance(entry, str):
        dataset, dot, name = entry.rpartition(".")
        holders = known.metric_datasets.get(name)
        metric = holders is not None and (not dot or dataset in holders)
        return ("metric" if metric else "dimension", entry, {})
    assert isinstance(entry, dict)
    if "from" in entry:
        return ("live", str(entry.get("column")), entry)
    for shape in ("metric", "dimension", "record"):
        if shape in entry:
            return (shape, str(entry[shape]), entry)
    return ("unknown", "", entry)
