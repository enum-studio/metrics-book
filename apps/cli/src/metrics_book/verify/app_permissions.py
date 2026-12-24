"""Which roles gain or lose a permission of an app, which permissions change what
they cover, and which other keys of an app's file change, between two commits (D15
of docs/specs/2026-12-23-apps-and-their-contracts.md).

It reads apps/ at both commits in the project's checkout and lists what each
file gives. It asks the deployment nothing, so verification needs no wider
credential. No policy is evaluated: the policy files that changed are named
instead, since Cerbos decides who holds a permission in the end.

A reviewer reads the list as access evidence, so it never says nothing changed
where something was not compared.
"""

import json
from collections.abc import Collection, Mapping
from pathlib import Path, PurePosixPath
from typing import Any

from metrics_book.checks.changes import ChangesError, _git
from metrics_book.project import ProjectError, find_root, parse_yaml, validate
from metrics_book.project.app_files import (
    FOLDER,
    NAME,
    SCHEMA,
    WITH_PERMISSION,
    AppFile,
)
from metrics_book.project.domain_exposure import POLICIES
from metrics_book.verify.baseline import GIT_SHA

LIMIT = (
    "Listed from each file in apps/: the roles, label, marks and policy of each "
    "permission, the screens, opens, reads, provides, views and operations that "
    "name it, and every other key of the file before and after. This is not "
    "Cerbos's answer: no policy is evaluated, and who has a role is in Access."
)

# Compared permission by permission. Every other key of an app's file is compared
# whole, so a key the schema gains later is listed rather than skipped.
BY_PERMISSION = frozenset({"permissions", *WITH_PERMISSION})

type Apps = Mapping[str, AppFile]


def permission_changes(before: str | None, after: str) -> dict[str, object]:
    """The report `mb verify` carries as `app_permissions`. It never refuses:
    what it cannot read it says it did not compare."""
    if before is None:
        return _not_compared("a first deployment has no earlier commit")
    if not GIT_SHA.fullmatch(before):
        return _not_compared("the earlier commit is not a full commit id")
    if not GIT_SHA.fullmatch(after):
        return _not_compared("--sha is not a full commit id")
    try:
        root = find_root()
    except (ProjectError, OSError):
        return _not_compared("run mb verify in the project's checkout")
    for commit in (before, after):
        if _read(root, "cat-file", "-e", f"{commit}^{{commit}}") is None:
            return _not_compared(
                f"git finds no commit {commit} here; run git fetch in the "
                "project's checkout, then mb verify again"
            )
        # A folder that is not the project's would compare as having no apps.
        if _read(root, "cat-file", "-e", f"{commit}:./stack.yml") is None:
            return _not_compared(
                f"commit {commit[:12]} has no stack.yml in this folder; run mb "
                "verify in the project's folder"
            )
    old, new = _apps(root, before), _apps(root, after)
    policies = _read(
        root,
        *("diff", "--no-renames", "--name-only", "--relative", "-z"),
        *(before, after, "--", POLICIES),
    )
    if isinstance(old, str):
        return _not_compared(old)
    if isinstance(new, str):
        return _not_compared(new)
    if policies is None:
        return _not_compared("git could not read the policies there")
    (old_apps, old_broken), (new_apps, new_broken) = old, new
    broken = {
        name: "; ".join(side[name] for side in (old_broken, new_broken) if name in side)
        for name in sorted(old_broken.keys() | new_broken.keys())
    }
    apps = sorted((old_apps.keys() | new_apps.keys()) - broken.keys())
    return {
        "compared": True,
        "complete": not broken,
        "from": before,
        "to": after,
        **_compare(old_apps, new_apps, broken),
        "policy_files_changed": sorted(filter(None, policies.split("\0")))
        if apps or broken
        else [],
        "apps": apps,
        "not_compared_apps": broken,
        "limit": LIMIT,
    }


def permission_lines(report: Mapping[str, Any]) -> list[str]:
    """The report as a reviewer reads it; nothing for a project with no apps."""
    if not report["compared"]:
        return [f"App permissions not compared: {report['reason']}."]
    broken = report["not_compared_apps"]
    if not report["apps"] and not broken:
        return []
    # What was not looked at comes first, so no line below reads as the whole.
    unseen = [
        f"  Not evaluated: {path} changed, which can change who holds a permission."
        for path in report["policy_files_changed"]
    ]
    unseen += [f"  Unread: {name}: {reason}" for name, reason in broken.items()]
    # First: where the app runs and what it is told weigh more than a role.
    lines = [
        f"  {row['app_label']}: {row['key']} changed from {_value(row['before'])} "
        f"to {_value(row['after'])} [{row['app']}]"
        for row in report["app_changed"]
    ]
    lines += [
        f"  {row['role']} gains: {row['label']} {_where(row)}{_narrowed(row)}"
        f"{_covers(row)} {_key(row)}"
        for row in report["gains"]
    ]
    lines += [
        f"  {row['role']} loses: {row['label']} {_where(row)}{_narrowed(row)} "
        f"{_key(row)}"
        for row in report["losses"]
    ]
    lines += [_change_line(row) for row in report["changed"]]
    lines += [
        f"  {row['label']} {_where(row)}: policy changed from "
        f"{row['before'] or 'none'} to {row['after'] or 'none'} {_key(row)}"
        for row in report["policy_changed"]
    ]
    lines += [
        f"  {row['role']} holds now, the earlier file unread: {row['label']} "
        f"{_where(row)}{_narrowed(row)}{_covers(row)} {_key(row)}"
        for row in report["holds"]
    ]
    if report.get("rollback"):
        lines.append(
            "  This is a rollback: the baseline and --sha are one commit, so apps/ "
            "is the same in both."
        )
    elif not lines and not broken:
        lines = [
            "  No file in apps/ gives or takes a role."
            if report["policy_files_changed"]
            else "  No role gains or loses a permission."
        ]
    heading = f"App permissions from {report['from'][:12]} to {report['to'][:12]}:"
    # A label is text of the pull request under review: it must not write lines
    # of its own.
    return [
        _printable(line) for line in (heading, *unseen, *lines, f"  {report['limit']}")
    ]


def _compare(old: Apps, new: Apps, broken: Collection[str]) -> dict[str, object]:
    """The rows of the report. An app that did not read on one side is not
    compared; where it reads now, what it gives is listed as held."""
    gains: list[dict[str, object]] = []
    losses: list[dict[str, object]] = []
    changed: list[dict[str, object]] = []
    narrowed: list[dict[str, object]] = []
    holds: list[dict[str, object]] = []
    app_changed: list[dict[str, object]] = []
    for name in sorted(old.keys() | new.keys()):
        earlier, later = old.get(name), new.get(name)
        if name in broken:
            if later is not None:
                holds += [
                    _given(None, later, permission, role)
                    for permission in sorted(later.document["permissions"])
                    for role in sorted(later.holders(permission))
                ]
            continue
        app_changed += _app_changes(earlier, later)
        given = earlier.document["permissions"] if earlier else {}
        gives = later.document["permissions"] if later else {}
        for permission in sorted(given.keys() | gives.keys()):
            was = (
                set(earlier.holders(permission))
                if earlier and permission in given
                else set()
            )
            now = (
                set(later.holders(permission))
                if later and permission in gives
                else set()
            )
            if later is not None:
                gains += [
                    _given(earlier, later, permission, role)
                    for role in sorted(now - was)
                ]
            if earlier is not None:
                losses += [
                    _row(earlier, permission, role, now) for role in sorted(was - now)
                ]
            if not (earlier and later and permission in given and permission in gives):
                continue
            row = _row(later, permission, None, now)
            del row["role"]
            if change := _change(earlier, later, permission):
                changed.append({**row, **change})
            policies = (given[permission].get("policy"), row["policy"])
            if policies[0] != policies[1]:
                del row["policy"]
                narrowed.append({**row, "before": policies[0], "after": policies[1]})
    for rows in (gains, losses, changed, holds):
        rows.sort(key=lambda row: not row["sensitive"])
    return {
        "gains": gains,
        "losses": losses,
        "changed": changed,
        "policy_changed": narrowed,
        "holds": holds,
        "app_changed": app_changed,
    }


def _app_changes(
    earlier: AppFile | None, later: AppFile | None
) -> list[dict[str, object]]:
    """The keys of one app's file, outside its permissions, that read differently;
    a new or removed app has none on one side."""
    app = later or earlier
    assert app is not None
    before = earlier.document if earlier else {}
    after = later.document if later else {}
    return [
        {
            "app": app.name,
            "app_label": app.document["label"],
            "key": key,
            "before": before.get(key),
            "after": after.get(key),
        }
        for key in sorted((before.keys() | after.keys()) - BY_PERMISSION)
        if before.get(key) != after.get(key)
    ]


def _coverage(
    earlier: AppFile | None, later: AppFile, permission: str
) -> list[dict[str, object]]:
    """The entries that name a permission, what each unmasks, and which of its
    other keys read differently in the earlier file, whichever permission it
    named there: a move or a rename must not hide what else changed."""
    before = _entries(earlier) if earlier else {}
    return [
        {
            "entry": entry,
            "unmask": sorted(declared.get("unmask", ())),
            "changed": [
                key
                for key in _differing(before.get(entry, declared), declared)
                if key not in ("permission", "unmask")
            ],
        }
        for entry, declared in sorted(_covered(later, permission).items())
    ]


def _differing(before: Mapping[str, Any], after: Mapping[str, Any]) -> list[str]:
    return sorted(
        key for key in before.keys() | after.keys() if before.get(key) != after.get(key)
    )


def _change(
    earlier: AppFile, later: AppFile, permission: str
) -> dict[str, object] | None:
    """How a permission that stays reads differently: its words and marks, and
    what names it, so that what it allows cannot grow unseen."""
    before = earlier.document["permissions"][permission]
    after = later.document["permissions"][permission]
    was: dict[str, object] = {}
    if before["label"] != after["label"]:
        was["label"] = before["label"]
    for mark in ("writes", "sensitive", "guests"):
        if (before.get(mark) is True) != (after.get(mark) is True):
            was[mark] = before.get(mark) is True
    old, new = _covered(earlier, permission), _covered(later, permission)
    more = [
        each
        for each in _coverage(earlier, later, permission)
        if each["entry"] not in old
    ]
    less = sorted(old.keys() - new.keys())
    differently = [
        {
            "entry": entry,
            "keys": _differing(old[entry], new[entry]),
            "unmask_before": sorted(old[entry].get("unmask", ())),
            "unmask": sorted(new[entry].get("unmask", ())),
        }
        for entry in sorted(old.keys() & new.keys())
        if old[entry] != new[entry]
    ]
    if not (was or more or less or differently):
        return None
    return {
        "was": was,
        "covers_more": more,
        "covers_less": less,
        "covers_differently": differently,
    }


def _entries(app: AppFile) -> dict[str, Mapping[str, Any]]:
    """Every entry of an app's file that names a permission."""
    return {
        f"{section}.{name}": entry
        for section in WITH_PERMISSION
        for name, entry in app.document.get(section, {}).items()
    }


def _covered(app: AppFile, permission: str) -> dict[str, Mapping[str, Any]]:
    return {
        name: entry
        for name, entry in _entries(app).items()
        if entry["permission"] == permission
    }


def _change_line(row: Mapping[str, Any]) -> str:
    said = [f"now covers {_entry(each)}" for each in row["covers_more"]]
    said += [f"no longer covers {entry}" for entry in row["covers_less"]]
    for each in row["covers_differently"]:
        others = [key for key in each["keys"] if key != "unmask"]
        if others:
            said.append(f"{each['entry']} changed its {', '.join(others)}")
        if "unmask" in each["keys"]:
            said.append(
                f"{each['entry']} unmasks {', '.join(each['unmask']) or 'nothing'}, "
                f"was {', '.join(each['unmask_before']) or 'nothing'}"
            )
    was = row["was"]
    if "label" in was:
        said.append(f'was called "{was["label"]}"')
    if "writes" in was:
        said.append(
            "now marked as changing something"
            if row["writes"]
            else "no longer marked as changing something"
        )
    if "sensitive" in was:
        said.append(
            "now marked sensitive" if row["sensitive"] else "no longer marked sensitive"
        )
    if "guests" in was:
        said.append(
            "now open to visitors of the demo without a sign-in"
            if row["guests"]
            else "no longer open to visitors of the demo"
        )
    holders = ", ".join(row["holders"]) or "nobody"
    return (
        f"  {row['label']} {_where(row)}, held by {holders}: "
        f"{'; '.join(said)} {_key(row)}"
    )


def _entry(covered: Mapping[str, Any]) -> str:
    said = str(covered["entry"])
    if covered["unmask"]:
        said += f", unmasking {', '.join(covered['unmask'])}"
    if covered["changed"]:
        said += f", which changed its {', '.join(covered['changed'])}"
    return said


def _covers(row: Mapping[str, Any]) -> str:
    said = "; ".join(f"covers {_entry(each)}" for each in row["covers"])
    return f": {said}" if said else ""


def _value(value: object) -> str:
    """Escaped to ASCII, so a letter that only looks like another shows."""
    return "none" if value is None else json.dumps(value, sort_keys=True)


def _not_compared(reason: str) -> dict[str, object]:
    return {"compared": False, "complete": False, "reason": reason}


def _printable(line: str) -> str:
    return "".join(each if each.isprintable() else " " for each in line)


def _key(row: Mapping[str, Any]) -> str:
    """The names the schema holds to a pattern, last on a line: a label is free
    text and could name anything."""
    return f"[{row['app']}.{row['permission']}]"


def _where(row: Mapping[str, Any]) -> str:
    marks = [row["app_label"]]
    marks += ["sensitive"] if row["sensitive"] else []
    marks += ["changes something"] if row["writes"] else []
    marks += ["open to visitors of the demo"] if row["guests"] else []
    return f"({', '.join(marks)})"


def _narrowed(row: Mapping[str, Any]) -> str:
    return f", as the policy {row['policy']} narrows it" if row["policy"] else ""


def _row(
    app: AppFile, permission: str, role: str | None, holders: set[str]
) -> dict[str, object]:
    entry = app.document["permissions"][permission]
    return {
        "role": role,
        "app": app.name,
        "app_label": app.document["label"],
        "permission": permission,
        "label": entry["label"],
        "writes": entry.get("writes") is True,
        "sensitive": entry.get("sensitive") is True,
        "guests": entry.get("guests") is True,
        "policy": entry.get("policy"),
        "holders": sorted(holders),
    }


def _given(
    earlier: AppFile | None, later: AppFile, permission: str, role: str
) -> dict[str, object]:
    """A role's row for what it has now, with what the permission covers: a new,
    harmlessly named one may take over what another covered."""
    return {
        **_row(later, permission, role, set(later.holders(permission))),
        "covers": _coverage(earlier, later, permission),
    }


def _read(root: Path, *arguments: str) -> str | None:
    try:
        return _git(root, "--no-replace-objects", *arguments)
    except (ChangesError, OSError):
        return None


def _apps(root: Path, commit: str) -> tuple[Apps, dict[str, str]] | str:
    """The app files that read at a commit, and why each other one was left out;
    or why apps/ cannot be listed there at all."""
    unlisted = "git could not read apps/ there"
    folder = _read(root, "ls-tree", "-z", commit, "--", FOLDER)
    if folder is None:
        return unlisted
    if not folder:
        return {}, {}
    if folder.split()[1] != "tree":
        return f"apps is not a folder at {commit[:12]}, but a link, submodule or file"
    listed = _read(root, "ls-tree", "-z", commit, "--", f"{FOLDER}/")
    if listed is None:
        return unlisted
    apps: dict[str, AppFile] = {}
    broken: dict[str, str] = {}
    for line in filter(None, listed.split("\0")):
        header, relative = line.split("\t", 1)
        path = PurePosixPath(relative)
        if path.suffix != ".yml" or not NAME.fullmatch(path.stem):
            continue
        # A link's blob is the path it points at, not the file that was served.
        regular = header.startswith("100")
        source = (
            _read(root, "cat-file", "blob", f"{commit}:./{relative}")
            if regular
            else None
        )
        try:
            if source is None:
                raise ProjectError(f"{relative} cannot be read")
            document = parse_yaml(relative, source)
            validate(relative, document, SCHEMA)
        except ProjectError:
            broken[path.stem] = f"{relative} does not read at {commit[:12]}"
            continue
        apps[path.stem] = AppFile(path.stem, root / relative, document, source)
    return apps, broken
