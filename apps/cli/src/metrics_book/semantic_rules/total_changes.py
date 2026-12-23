"""A running total that a change makes start again from nothing.

Postgres finds what counts in a total by the action's name, the total's name and the
unit. A change of one of them finds none of the earlier presses, so somebody who used
up their day has a whole one again when it is deployed. Nothing is wrong with the
file, so only a comparison with the branch it merges into can say it.
"""

from collections.abc import Sequence
from pathlib import Path
from typing import Any

from metrics_book.checks.domains import _git, _merge_base
from metrics_book.output import codes
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.writes import read_writes
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import read_document

FOLDER = "actions"
RULE = (
    "A running total is known by its action, its own name and its unit, so a change "
    "of one starts it from nothing"
)
# What a sum counts where each row says it.
BY_ROW = "the unit of the row"


def _mapping(value: Any) -> dict[Any, Any]:
    return value if isinstance(value, dict) else {}


def _counted(document: Any) -> dict[str, str]:
    """What each total of an action counts. The file may be of an older format."""
    action = _mapping(document)
    fields = action.get("fields")
    units = {
        str(field.get("name")): field.get("unit")
        for field in map(_mapping, fields if isinstance(fields, list) else [])
    }
    found = {}
    for name, total in _mapping(action.get("totals")).items():
        if "sum" in _mapping(total):
            unit = units.get(str(total["sum"]))
            found[str(name)] = unit if isinstance(unit, str) else BY_ROW
        else:
            found[str(name)] = "how many"
    return found


def _before(project: Path, base: str) -> dict[str, dict[str, str] | None]:
    """The totals of each action at the base, by the action's name. None for one that
    this change leaves as it is, which nobody has to read."""
    names = _git(project, "ls-tree", "--name-only", "-z", base, "--", f"{FOLDER}/")
    options = ("--name-only", "--no-renames", "--relative", "-z")
    changed = _git(project, "diff", *options, base, "--", FOLDER)
    touched = set((changed or "").split("\0"))
    found: dict[str, dict[str, str] | None] = {}
    for path in (names or "").split("\0"):
        if not path.endswith(".yml"):
            continue
        found[Path(path).stem] = None
        if path not in touched:
            continue
        try:
            document = parse_yaml(path, _git(project, "show", f"{base}:./{path}") or "")
        except (ProjectError, UnicodeDecodeError):
            # A broken file at the base must not stop the change that repairs it.
            continue
        found[Path(path).stem] = _counted(document)
    return found


def total_change_warnings(
    root: Path, blocks: Sequence[AmlBlock], **_: object
) -> list[Problem]:
    """A warning for each total that finds none of its earlier presses after this
    change. Without git, or a default branch to compare with, there is none."""
    project = root.parent
    now = {each.name: each for each in read_writes(project, FOLDER)}
    totals = {name: _counted(each.document) for name, each in now.items()}
    if not any(totals.values()):
        return []
    base = _merge_base(project)
    before = _before(project, base) if base else {}
    # A new action may be one of these under another name.
    gone = [name for name, held in before.items() if held and name not in now]

    found: list[Problem] = []
    for name, counted in totals.items():
        earlier = before.get(name) or {}
        lost = [total for total in earlier if total not in counted]
        for total, what in counted.items():
            if total in earlier:
                if what == earlier[total]:
                    continue
                said = f"{total} counted {earlier[total]} and now counts {what}"
            elif lost:
                said = f"{total} is new, and {', '.join(lost)} of {name} is gone"
            elif gone and name not in before:
                said = f"{name} is new, and {', '.join(gone)} with a total is gone"
            else:
                continue
            document = read_document(now[name].path, now[name].source)
            found.append(
                Problem(
                    now[name].path,
                    document.problem(["totals", total], RULE).line,
                    said,
                    codes.ACTIONS_TOTAL_RESTARTS,
                    f"totals.{total}",
                    total,
                    RULE,
                    f"{said}. Whoever used up their total has a whole one again once "
                    "this is deployed. Keep the name and the unit, or say in the pull "
                    "request that everybody starts again.",
                    severity="warning",
                )
            )
    return found
