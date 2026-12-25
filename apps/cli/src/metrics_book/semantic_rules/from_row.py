"""What an action's `from_row` may name: columns of its own row that may leave.
And which picked rows' keys and fetched choices may.

`mb check` names each fault where it stands in the action's file
(`semantic_rules/writes.py`), and `mb build` refuses those that would let a tagged
value out. Both ask the functions here. The api asks again at every press, of the tags
the columns carry then.
"""

from collections.abc import Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.action_kinds import action_from_row
from metrics_book.project.app_operations import app_documents
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.policy_tags import load_policy_tags
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.row_fill import Names, fill_of, filled_dimensions

NO_NAMES = Names({}, {})


def held_tags(
    home: Path, blocks: Sequence[AmlBlock], document: Mapping[str, Any]
) -> Iterator[tuple[str, str]]:
    """Each column with the policy tags it carries that `unmask` does not name."""
    # app_files reads this package's rules, so it is imported when it is needed.
    from metrics_book.project.app_files import field_tags

    if not (columns := action_from_row(document)):
        return
    tagged = field_tags(home, set(load_policy_tags(home)), blocks)
    for column in columns:
        held = tagged.dimension_tags(column) - set(document.get("unmask", ()))
        if held:
            yield column, ", ".join(sorted(held))


def held_picks(
    home: Path, blocks: Sequence[AmlBlock], document: Mapping[str, Any]
) -> Iterator[tuple[str, str, str]]:
    """Each `row` field whose key carries policy tags that `unmask` does not name, with
    the key and those tags. A record keeps its values here, so its keys never leave."""
    from metrics_book.project.app_files import field_tags

    picks = [
        (field["name"], field["of"])
        for field in document["fields"]
        if field["type"] == "row"
    ]
    if not picks or "records" in document["target"]:
        return
    unmask = _unmasked(home, document)
    tagged = field_tags(home, set(load_policy_tags(home)), blocks)
    for name, key in picks:
        if held := tagged.dimension_tags(key) - unmask:
            yield name, key, ", ".join(sorted(held))


def held_choices(
    home: Path, document: Mapping[str, Any]
) -> Iterator[tuple[str, str, str]]:
    """Each field whose choices are a column of a read's result with policy tags that
    `unmask` does not name, with the column as <read>.<column> and those tags. A record
    takes no such field, which options_from_invalid says, so nothing leaves by one."""
    if "records" in document["target"]:
        return
    for field in document["fields"]:
        if (given := field.get("options_from")) is None:
            continue
        wanted = {"action": given} if isinstance(given, str) else given
        read = _document(home, home / "actions" / f"{wanted['action']}.yml")
        # What the read must be is options_from_invalid's to say.
        results = read.get("result") if isinstance(read, dict) else None
        for table in results if isinstance(results, list) else ():
            if not isinstance(table, dict) or not isinstance(
                table.get("columns"), list
            ):
                continue
            columns = [each for each in table["columns"] if isinstance(each, dict)]
            value = wanted.get("value", columns[0].get("name") if columns else None)
            for column in columns:
                if column.get("name") != value:
                    continue
                held = set(column.get("policy_tags", ())) - _unmasked(home, document)
                if held:
                    yield (
                        field["name"],
                        f"{wanted['action']}.{value}",
                        ", ".join(sorted(held)),
                    )


def _unmasked(home: Path, document: Mapping[str, Any]) -> set[str]:
    """The policy tags that may leave with the action: an app's file says it for the
    app's operation."""
    target = document["target"]
    if "app" not in target:
        return set(document.get("unmask", ()))
    app = app_documents(home).get(target["app"], {})
    operation = app.get("operations", {}).get(target["operation"], {})
    return set(operation.get("unmask", ()))


def _document(home: Path, path: Path) -> Any:
    """The file as written; None where its own check refuses that it cannot be read."""
    try:
        return parse_yaml(path.relative_to(home).as_posix(), path.read_text())
    except (OSError, UnicodeError, ProjectError):
        return None


def listed_by_apps(home: Path, action: str) -> Iterator[str]:
    """The apps whose page may ask for the action, by name."""
    for path in definition_inputs(home, "apps"):
        document = _document(home, path)
        listed = document.get("actions") if isinstance(document, dict) else None
        if isinstance(listed, list) and action in listed:
            yield path.stem


def filled(
    home: Path, action: str, names: Names = NO_NAMES
) -> Iterator[tuple[str, str, str]]:
    """Each field of the action that a table starts from a column of its row, as the
    page's file, the field and the dimension. `row_fill` reads the `fill` and what its
    names stand for, as the check of that key does."""
    for path in definition_inputs(home, "pages"):
        for table in _tables(_document(home, path)):
            for field, column in fill_of(table).get(action, {}).items():
                for dimension in sorted(filled_dimensions(table, column, names)):
                    yield path.relative_to(home).as_posix(), field, dimension


def _tables(document: Any) -> Iterator[Mapping[Any, Any]]:
    """Every table block at any depth, each mapping and list once."""
    left, seen = [document], set()
    while left:
        value = left.pop()
        if id(value) in seen or not isinstance(value, dict | list):
            continue
        seen.add(id(value))
        if isinstance(value, dict):
            if isinstance(table := value.get("table"), dict):
                yield table
            left += value.values()
        else:
            left += value


def tagged_rule(column: str, held: str) -> tuple[str, str]:
    """The rule and the fix for a column that carries a tag."""
    return (
        f"{column} has the policy tag {held}, and what is under from_row leaves for an "
        "outside service",
        f"Remove it, or add unmask: [{held}]: it then leaves for whoever sees it in "
        "the clear, and refuses the press for everybody else.",
    )


def _where(target: Mapping[str, Any]) -> str:
    return (
        f" to operations.{target['operation']} in apps/{target['app']}.yml"
        if "app" in target
        else ""
    )


def choice_rule(column: str, held: str, target: Mapping[str, Any]) -> tuple[str, str]:
    """The rule and the fix for choices that carry a tag."""
    return (
        f"{column} has the policy tag {held}, and the choice picked from it leaves for "
        "an outside service",
        f"Take the value from a column without a tag, or add unmask: [{held}]"
        f"{_where(target)}: the choice then leaves for whoever sees it in the clear, "
        "and is kept with the send and in backups.",
    )


def pick_rule(key: str, held: str, target: Mapping[str, Any]) -> tuple[str, str]:
    """The rule and the fix for a picked row whose key carries a tag."""
    return (
        f"{key} has the policy tag {held}, and the key of a picked row leaves for an "
        "outside service",
        f"Pick a row of a model whose key has no tag, or add unmask: [{held}]"
        f"{_where(target)}: "
        "the key then leaves for whoever sees it in the clear, is kept with the send "
        "and in backups, and refuses the press for everybody else.",
    )


def app_rule(app: str, action: str) -> tuple[str, str]:
    """The rule and the fix for an action with `unmask` that an app lists."""
    return (
        f"apps/{app}.yml lists {action}, and what its handler gives back is told to "
        "the app's page, which is another origin",
        f"Remove {action} from actions in apps/{app}.yml, or unmask and the "
        "tagged columns and keys it names.",
    )


def build_refusals(
    home: Path, blocks: Sequence[AmlBlock], name: str, document: Mapping[str, Any]
) -> list[Refusal]:
    """What `mb build` refuses of one action: a tagged value that could leave."""
    file = f"actions/{name}.yml"
    return [
        *(
            Refusal(
                codes.ACTIONS_FROM_ROW_TAGGED,
                f"{file}:from_row",
                column,
                *tagged_rule(column, held),
            )
            for column, held in held_tags(home, blocks, document)
        ),
        *(
            Refusal(
                codes.ACTIONS_ROW_OF_TAGGED,
                f"{file}:fields.{field}.of",
                key,
                *pick_rule(key, held, document["target"]),
            )
            for field, key, held in held_picks(home, blocks, document)
        ),
        *(
            Refusal(
                codes.ACTIONS_OPTIONS_FROM_TAGGED,
                f"{file}:fields.{field}.options_from",
                column,
                *choice_rule(column, held, document["target"]),
            )
            for field, column, held in held_choices(home, document)
        ),
        *(
            Refusal(
                codes.ACTIONS_UNMASK_IN_APP, f"{file}:unmask", app, *app_rule(app, name)
            )
            for app in (listed_by_apps(home, name) if "unmask" in document else ())
        ),
    ]
