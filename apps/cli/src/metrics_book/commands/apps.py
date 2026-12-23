"""mb apps: the project's apps with their own backend, as apps/<name>.yml
declares them. It reads the checkout; nothing is asked of an app or a deployment."""

import difflib
from pathlib import Path
from typing import Any

import typer

from metrics_book.commands import JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, find_root
from metrics_book.project.app_files import (
    FOLDER,
    GOALS,
    AppFile,
    compiled_app,
    load_app_files,
)
from metrics_book.project.pages import load_shell
from metrics_book.project.ui import default_ui

app = typer.Typer(
    help=(
        "List the project's apps with their own backend, and show who can do what "
        "in one. An app opens in the web app's sidebar. Actions, governed reads, "
        "live values, feeds and work are checked and not served yet."
    )
)
CODES = (
    codes.APPS_INVALID,
    codes.APPS_NOT_FOUND,
    codes.REPOSITORY_NOT_FOUND,
    codes.PROJECT_UNUSABLE,
    codes.FILESYSTEM,
)
NOT_SERVED = "not served yet"
OFF = "off in shell.yml"
# Every contract of the file but its permissions, and what each one is.
CONTRACTS = {
    "screens": "Screens",
    "opens": "Opened from a page or another app",
    "operations": "Accepts from an action",
    "actions": "Actions it may ask for",
    "records": "Record types it may read",
    "links": "Pages it may open",
    "reads": "Governed numbers it may read",
    "provides": "Live values for pages",
    "views": "Views for pages",
    "feeds": "Feeds the warehouse",
    "work": "Work it tells people about",
}
# The contracts this version runs. A step that serves another one adds it here.
SERVED = ("screens", "records", "links")


def _root() -> Path:
    try:
        return find_root()
    except ProjectError as error:
        raise project_unusable(error) from error


def _apps(root: Path) -> tuple[AppFile, ...]:
    try:
        return load_app_files(root)
    except ProjectError as error:
        raise refuse(
            codes.APPS_INVALID,
            str(error),
            field=error.field or FOLDER,
            value=error.value,
            suggestion=error.suggestion or "Fix the file, then run mb check.",
        ) from error


def _places(root: Path, name: str) -> list[dict[str, object]]:
    """Where shell.yml lists the app: the group, and the screen, None for its first."""
    try:
        groups = load_shell(root).get("groups", [])
    except ProjectError as error:
        raise project_unusable(error, field="shell.yml") from error
    return [
        {"group": group["name"], "screen": entry.get("screen")}
        for group in groups
        for entry in group["pages"]
        if isinstance(entry, dict) and entry.get("app") == name != GOALS
    ]


def _served(root: Path) -> bool:
    """Whether the web app opens apps; ui in shell.yml can turn that off."""
    try:
        ui = default_ui(load_shell(root).get("ui"))
    except ProjectError as error:
        raise project_unusable(error, field="shell.yml") from error
    return bool(ui["enabled"]) and not {"apps", "pages"} & {*ui["sections"]["off"]}


def _permission_line(name: str, permission: dict[str, Any]) -> str:
    marks = [
        word
        for key, word in (("writes", "changes something"), ("sensitive", "sensitive"))
        if permission.get(key) is True
    ]
    holders = ", ".join(permission["roles"]) or "nobody"
    noted = f" ({', '.join(marks)})" if marks else ""
    return f"  {permission['label']}{noted}: {holders}  [{name}]"


def _contract_lines(key: str, entries: Any) -> list[str]:
    lines = [CONTRACTS[key] + ("" if key in SERVED else f" ({NOT_SERVED})") + ":"]
    if isinstance(entries, list):
        return [*lines, *(f"  {name}" for name in entries)]
    for name, entry in entries.items():
        parts = [
            str(entry[part])
            for part in ("label", "path", "object", "rows", "by", "entity")
            if part in entry
        ]
        if "metrics" in entry:
            parts.append("metrics " + ", ".join(entry["metrics"]))
        if "columns" in entry:
            parts.append("columns " + ", ".join(entry["columns"]))
        if "permission" in entry:
            parts.append(f"needs {entry['permission']}")
        lines.append(f"  {name}: {'; '.join(parts)}")
    return lines


def _text(shown: dict[str, Any], places: list[dict[str, object]], opens: bool) -> str:
    listed = ", ".join(
        f"{place['group']} ({place['screen'] or 'its first screen'})"
        for place in places
    )
    lines = [
        f"{shown['label']}  {shown['name']}",
        *([shown["description"]] if "description" in shown else []),
        "",
        f"Owner: {shown['owner']}",
        f"Origin: {shown['origin']}",
        f"Contract: {shown['contract']}",
        *(
            [f"Service account: {shown['service_account']}"]
            if "service_account" in shown
            else []
        ),
        *(
            [f"Receives about the person: {', '.join(shown['attributes'])}"]
            if shown.get("attributes")
            else []
        ),
        f"In the sidebar{'' if opens else f' ({OFF})'}: "
        f"{listed or 'not listed in shell.yml'}",
        "",
        "Who can do what:",
        *(
            _permission_line(name, entry)
            for name, entry in shown["permissions"].items()
        ),
    ]
    for key in CONTRACTS:
        if shown.get(key):
            lines += ["", *_contract_lines(key, shown[key])]
    return "\n".join(lines)


@app.command("list")
@refusing("apps list", CODES)
def list_apps(json_output: JsonOption = False) -> None:
    """List the apps in apps/ with their screens and the roles that may open them.

    The project's own frontends in access/apps.yml are not listed here.

    Example: mb apps list --json
    """
    root = _root()
    opens = _served(root)
    rows: list[dict[str, object]] = []
    lines: list[str] = []
    for each in _apps(root):
        shown = compiled_app(each)
        roles = sorted(
            {role for entry in shown["permissions"].values() for role in entry["roles"]}
        )
        rows.append(
            {
                "name": each.name,
                "label": shown["label"],
                "description": shown.get("description"),
                "owner": shown["owner"],
                "origin": shown["origin"],
                "contract": shown["contract"],
                "screens": list(shown["screens"]),
                "opened_by": roles,
                "served": opens,
                "file": f"{FOLDER}/{each.name}.yml",
            }
        )
        lines.append(
            f"{each.name}  {shown['label']}  {shown['origin']}  "
            f"opened by {', '.join(roles) or 'nobody'}"
        )
    text = "\n".join(lines)
    emit(
        "apps list",
        Result(details={"apps": rows}),
        json_output=json_output,
        text=text
        + (
            ""
            if opens
            else "\n\nThe web app opens none of them: ui in shell.yml turns apps off."
        )
        if rows
        else f"No apps. Declare one in {FOLDER}/<name>.yml; see mb help apps.",
    )


@app.command()
@refusing("apps show", CODES)
def show(name: str, json_output: JsonOption = False) -> None:
    """Show who can do what in an app, and what it reads, feeds and accepts.

    `served` says whether the web app opens apps, which ui in shell.yml can turn
    off. `not_served` lists the contracts this version checks and does not run.

    Example: mb apps show purchasing --json
    """
    root = _root()
    apps = {each.name: each for each in _apps(root)}
    if name not in apps:
        near = difflib.get_close_matches(name, sorted(apps), n=1, cutoff=0)
        raise refuse(
            codes.APPS_NOT_FOUND,
            f"{FOLDER}/ declares no app called {name}",
            field="name",
            value=name,
            suggestion=f"Use {near[0]}, or run mb apps list."
            if near
            else f"Declare it in {FOLDER}/{name}.yml; see mb help apps.",
        )
    shown = compiled_app(apps[name])
    places = _places(root, name)
    opens = _served(root)
    emit(
        "apps show",
        Result(
            details={
                "app": shown,
                "sidebar": places,
                "served": opens,
                "not_served": [
                    key for key in CONTRACTS if key not in SERVED and shown.get(key)
                ],
                "file": f"{FOLDER}/{name}.yml",
            }
        ),
        json_output=json_output,
        text=_text(shown, places, opens),
    )
