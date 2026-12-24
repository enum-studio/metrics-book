"""An action that no screen has a button for, or whose label its button cuts.

A person can only press what a screen offers, and nothing else says when an
action is offered nowhere: the file is right and `mb actions run` works. Each
place is read from the files as written, whatever else a page says, so a key
this check does not know never makes it guess wrong about the rest:

- an `actions:` list anywhere in a page: at its top, under a table block, a
  records block or a custom block;
- a records block, which offers every action that writes its type;
- an HTML report's `actions:` and an app file's `actions:`, whose page asks with
  a key, or without one for an action that starts from nothing;
- the screens' own buttons: a note on a trend chart, a target on a metric's
  Budget tab and the explanation of a follow-up in the Inbox.

A warning, never a refusal: an action for the API and `mb` alone is allowed.
"""

from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from metrics_book.output import codes
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.action_kinds import starts_from_nothing
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.writes import WriteDefinition, read_writes
from metrics_book.semantic_roots import APPS_FOLDER, META_FILE
from metrics_book.semantic_rules.aml import AmlBlock, files_under
from metrics_book.semantic_rules.rules import Problem

RULE = (
    "No screen has a button for this action, so only the API and mb can run it. If "
    "that is meant, nothing is wrong: no key turns this warning off"
)


# What a button holds before it cuts its words (action-button in the web app).
LABEL_ROOM = 28
LABEL_RULE = f"A button has room for {LABEL_ROOM} characters and cuts a longer label"


def _mapping(value: Any) -> dict[Any, Any]:
    return value if isinstance(value, dict) else {}


def _names(value: Any) -> set[str]:
    return (
        {each for each in value if isinstance(each, str)}
        if isinstance(value, list)
        else set()
    )


def _entries(document: Any) -> Iterator[tuple[object, Any]]:
    """Every key and value at any depth, each mapping and list once."""
    left, seen = [document], set()
    while left:
        value = left.pop()
        if id(value) in seen or not isinstance(value, dict | list):
            continue
        seen.add(id(value))
        if isinstance(value, dict):
            yield from value.items()
            left += value.values()
        else:
            left += value


def _document(home: Path, path: Path) -> dict[Any, Any]:
    """The file as written; {} where another rule refuses that it cannot be read."""
    if path.suffix not in (".yml", ".yaml"):
        return {}
    try:
        return _mapping(parse_yaml(path.relative_to(home).as_posix(), path.read_text()))
    except (OSError, UnicodeError, ProjectError):
        return {}


@dataclass(frozen=True)
class _Screens:
    """What the project's files put on a screen."""

    # By a page or a report.
    listed: frozenset[str]
    # By an app's file, which alone offers an action on the app's own operation.
    app_listed: frozenset[str]
    record_blocks: frozenset[str]
    has_trend: bool


def _screens(home: Path, root: Path) -> _Screens:
    listed: set[str] = set()
    record_blocks: set[str] = set()
    has_trend = False
    for path in definition_inputs(home, "pages"):
        for key, value in _entries(_document(home, path)):
            if key == "actions":
                listed |= _names(value)
            elif key == "records" and isinstance(_mapping(value).get("type"), str):
                record_blocks.add(value["type"])
            elif key == "trend":
                has_trend = True
    for path in files_under(root / APPS_FOLDER, missing_ok=True):
        if path.name != META_FILE:
            continue
        for report in _mapping(_document(home, path).get("apps")).values():
            listed |= _names(_mapping(report).get("actions"))
    app_listed: set[str] = set()
    for path in definition_inputs(home, "apps"):
        app_listed |= _names(_document(home, path).get("actions"))
    return _Screens(
        frozenset(listed),
        frozenset(app_listed),
        frozenset(record_blocks),
        has_trend,
    )


def _missing_button(
    name: str,
    action: dict[Any, Any],
    screens: _Screens,
    records: dict[str, dict[Any, Any]],
    followed: set[str],
) -> str | None:
    """The line that would give the action a button, or None where it has one."""
    target = _mapping(action.get("target"))
    if not target:
        return None  # The actions check refuses a file without one.
    line = f"actions: [{name}]"
    if "app" in target:
        if name in screens.app_listed:
            return None
        return f"Add {line} to apps/{target['app']}.yml, or to the list it has."
    if name in screens.listed or name in screens.app_listed:
        return None
    if starts_from_nothing(action):
        return f"Add {line} at the top of a file in pages/, or under a table block."
    entity = action.get("entity")
    kind = target.get("records")
    if not isinstance(kind, str):
        return f"Add {line} under a table block in pages/ whose rows are {entity}."
    if kind in screens.record_blocks:
        return None
    record = records.get(kind, {})
    attach = _mapping(record.get("attach"))
    if "explanation" in target:
        if kind in followed:
            return None
        return (
            f"Add follow_up: {{records: {kind}, assign: owner}} to an alert in "
            "alerts/, whose follow-ups the Inbox explains with it."
        )
    if kind == "annotation" and attach:
        if screens.has_trend and attach.get("date") != "period":
            return None
        return (
            "Add a trend block to a page in pages/, with attach.date: point or "
            "range in records/annotation.yml: a note is added on the chart."
        )
    if name == "set_budget" and kind == "budget" and attach:
        return None  # The Budget tab of a metric's page calls it by this name.
    return (
        f"Add - records: {{type: {kind}}} under a section's blocks: in pages/, or "
        f"{line} under a table block."
    )


def _long_labels(actions: Sequence[WriteDefinition]) -> Iterator[Problem]:
    """A warning for each label that its button cuts."""
    for each in actions:
        label = _mapping(each.document).get("label")
        if not isinstance(label, str) or len(label) <= LABEL_ROOM:
            continue
        lines = each.source.splitlines()
        yield Problem(
            each.path,
            next((at for at, line in enumerate(lines, 1) if line[:6] == "label:"), 1),
            f"The button of {each.name} cuts its label of {len(label)} characters",
            codes.ACTIONS_LABEL_LONG,
            "label",
            label,
            LABEL_RULE,
            f"Write a label of at most {LABEL_ROOM} characters, such as Create "
            "product, and put the rest in summary:, which stands above the button",
            severity="warning",
        )


def button_warnings(
    root: Path, blocks: Sequence[AmlBlock], **_: object
) -> list[Problem]:
    """A warning for each action that no screen offers, with the line to add, and for
    each whose label is too long for its button."""
    home = root.parent
    actions = list(read_writes(home, "actions"))
    if not actions:
        return []
    screens = _screens(home, root)
    records = {d.name: _mapping(d.document) for d in read_writes(home, "records")}
    followed = {
        kind
        for d in read_writes(home, "alerts")
        if isinstance(
            kind := _mapping(_mapping(d.document).get("follow_up")).get("records"), str
        )
    }
    return [
        Problem(
            each.path,
            1,
            f"No screen has a button for {each.name}",
            codes.ACTIONS_NO_BUTTON,
            "name",
            each.name,
            RULE,
            line,
            severity="warning",
        )
        for each in actions
        if (
            line := _missing_button(
                each.name, _mapping(each.document), screens, records, followed
            )
        )
    ] + list(_long_labels(actions))
