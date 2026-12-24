"""Which roles gain or lose a permission of an app between the commit a
deployment served and the one it serves now (D15 of
docs/specs/2026-12-23-apps-and-their-contracts.md).

It reads apps/ at both commits in the project's checkout and lists what each
file gives. It asks the deployment nothing, so verification needs no wider
credential. No policy is evaluated: the policy files that changed are named
instead, since Cerbos decides who holds a permission in the end.
"""

from collections.abc import Mapping
from pathlib import Path, PurePosixPath
from typing import Any

from metrics_book.checks.changes import ChangesError, _git
from metrics_book.project import ProjectError, find_root, parse_yaml, validate
from metrics_book.project.app_files import FOLDER, NAME, SCHEMA, AppFile
from metrics_book.project.domain_exposure import POLICIES
from metrics_book.verify.baseline import GIT_SHA

LIMIT = (
    "Listed from what each file in apps/ gives. No policy is evaluated, "
    "and who has a role is in Access."
)

type Grants = dict[tuple[str, str], tuple[AppFile, Mapping[str, Any]]]


def permission_changes(before: str | None, after: str) -> dict[str, object]:
    """The report `mb verify` carries as `app_permissions`. It never refuses:
    what it cannot read it says it did not compare."""
    if before is None:
        return _not_compared("a first deployment has no earlier commit")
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
    old, new = _grants(root, before), _grants(root, after)
    policies = _read(
        root,
        *("diff", "--no-renames", "--name-only", "--relative", "-z"),
        *(before, after, "--", POLICIES),
    )
    if old is None or new is None or policies is None:
        return _not_compared("git could not read apps/ or the policies there")
    (old_grants, old_apps, old_broken) = old
    (new_grants, new_apps, new_broken) = new
    broken = old_broken | new_broken
    apps = sorted((old_apps | new_apps) - broken.keys())
    gains: list[dict[str, object]] = []
    losses: list[dict[str, object]] = []
    narrowed: list[dict[str, object]] = []
    for key in sorted(old_grants.keys() | new_grants.keys()):
        if key[0] in broken:
            continue
        was, now = _holders(old_grants, key), _holders(new_grants, key)
        gains += [_row(new_grants[key], key, role, now) for role in sorted(now - was)]
        losses += [_row(old_grants[key], key, role, now) for role in sorted(was - now)]
        if key in old_grants and key in new_grants:
            earlier = old_grants[key][1].get("policy")
            later = new_grants[key][1].get("policy")
            if earlier != later:
                row = _row(new_grants[key], key, None, now)
                del row["role"], row["policy"]
                narrowed.append({**row, "before": earlier, "after": later})
    for rows in (gains, losses):
        rows.sort(key=lambda row: not row["sensitive"])
    return {
        "compared": True,
        "from": before,
        "to": after,
        "gains": gains,
        "losses": losses,
        "policy_changed": narrowed,
        "policy_files_changed": sorted(filter(None, policies.split("\0")))
        if apps or broken
        else [],
        "apps": apps,
        "not_compared_apps": dict(sorted(broken.items())),
        "limit": LIMIT,
    }


def permission_lines(report: Mapping[str, Any]) -> list[str]:
    """The report as a reviewer reads it; nothing for a project with no apps."""
    if not report["compared"]:
        return [f"App permissions not compared: {report['reason']}."]
    broken = report["not_compared_apps"]
    if not report["apps"] and not broken:
        return []
    lines = [
        f"  {row['role']} gains: {row['label']} {_where(row)}{_narrowed(row)}"
        for row in report["gains"]
    ]
    lines += [
        f"  {row['role']} loses: {row['label']} {_where(row)}"
        for row in report["losses"]
    ]
    lines += [
        f"  {row['label']} {_where(row)}: policy changed from "
        f"{row['before'] or 'none'} to {row['after'] or 'none'}"
        for row in report["policy_changed"]
    ]
    if not lines:
        lines = ["  No role gains or loses a permission."]
    lines += [
        f"  Not evaluated: {path} changed, which can change who holds a permission."
        for path in report["policy_files_changed"]
    ]
    lines += [f"  Unread: {name}: {reason}" for name, reason in broken.items()]
    heading = f"App permissions from {report['from'][:12]} to {report['to'][:12]}:"
    # A label is text of the pull request under review: it must not write lines
    # of its own.
    return [_printable(line) for line in (heading, *lines, f"  {report['limit']}")]


def _not_compared(reason: str) -> dict[str, object]:
    return {"compared": False, "reason": reason}


def _printable(line: str) -> str:
    return "".join(each if each.isprintable() else " " for each in line)


def _where(row: Mapping[str, Any]) -> str:
    marks = [row["app_label"]]
    marks += ["sensitive"] if row["sensitive"] else []
    marks += ["changes something"] if row["writes"] else []
    return f"({', '.join(marks)})"


def _narrowed(row: Mapping[str, Any]) -> str:
    return f", as the policy {row['policy']} narrows it" if row["policy"] else ""


def _row(
    grant: tuple[AppFile, Mapping[str, Any]],
    key: tuple[str, str],
    role: str | None,
    holders: set[str],
) -> dict[str, object]:
    app, entry = grant
    return {
        "role": role,
        "app": key[0],
        "app_label": app.document["label"],
        "permission": key[1],
        "label": entry["label"],
        "writes": entry.get("writes") is True,
        "sensitive": entry.get("sensitive") is True,
        "policy": entry.get("policy"),
        "holders": sorted(holders),
    }


def _holders(grants: Grants, key: tuple[str, str]) -> set[str]:
    return set(grants[key][0].holders(key[1])) if key in grants else set()


def _read(root: Path, *arguments: str) -> str | None:
    try:
        return _git(root, "--no-replace-objects", *arguments)
    except (ChangesError, OSError):
        return None


def _grants(root: Path, commit: str) -> tuple[Grants, set[str], dict[str, str]] | None:
    """Every permission of the apps at a commit, the apps' names, and why each
    file that does not read was left out. None when git cannot list apps/."""
    listed = _read(root, "ls-tree", "-z", "--name-only", commit, "--", f"{FOLDER}/")
    if listed is None:
        return None
    grants: Grants = {}
    apps: set[str] = set()
    broken: dict[str, str] = {}
    for relative in filter(None, listed.split("\0")):
        path = PurePosixPath(relative)
        if path.suffix != ".yml" or not NAME.fullmatch(path.stem):
            continue
        apps.add(path.stem)
        source = _read(root, "cat-file", "blob", f"{commit}:./{relative}")
        try:
            if source is None:
                raise ProjectError(f"{relative} cannot be read")
            document = parse_yaml(relative, source)
            validate(relative, document, SCHEMA)
        except ProjectError:
            broken[path.stem] = f"{relative} does not read at {commit[:12]}"
            continue
        app = AppFile(path.stem, root / relative, document, source)
        for name, entry in document["permissions"].items():
            grants[app.name, name] = (app, entry)
    return grants, apps, broken
