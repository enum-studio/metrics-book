"""What an action's `from_row` may name: columns of its own row that may leave.

`mb check` names each fault where it stands in the action's file
(`semantic_rules/writes.py`), and `mb build` refuses the two that would let a tagged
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
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.policy_tags import load_policy_tags
from metrics_book.semantic_rules.aml import AmlBlock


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


def filled(home: Path, action: str) -> Iterator[tuple[str, str, str]]:
    """Each field of the action that a table starts from a column of its row, as the
    page's file, the field and the column. It reads `fill: {<action>: {<field>:
    <column>}}` under a table, and leaves a fill it cannot read to that key's check."""
    for path in definition_inputs(home, "pages"):
        for table in _tables(_document(home, path)):
            fill = table.get("fill")
            fields = fill.get(action) if isinstance(fill, dict) else None
            if not isinstance(fields, dict):
                continue
            for field, column in fields.items():
                if isinstance(column, str):
                    yield path.relative_to(home).as_posix(), str(field), column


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


def app_rule(app: str, action: str) -> tuple[str, str]:
    """The rule and the fix for an action with `unmask` that an app lists."""
    return (
        f"apps/{app}.yml lists {action}, and what its handler gives back is told to "
        "the app's page, which is another origin",
        f"Remove {action} from actions in apps/{app}.yml, or the tagged columns from "
        "from_row.",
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
                codes.ACTIONS_UNMASK_IN_APP, f"{file}:unmask", app, *app_rule(app, name)
            )
            for app in (listed_by_apps(home, name) if "unmask" in document else ())
        ),
    ]
