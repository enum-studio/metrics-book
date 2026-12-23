import difflib
import json
from collections.abc import Callable
from pathlib import Path
from typing import Annotated, Any, NoReturn

import typer
import yaml
from yaml import MappingNode, Node, SequenceNode

from metrics_book.brand.assets import safe_write
from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import EXIT_CODES, Result, emit, refusing
from metrics_book.project import ProjectError, find_root, parse_yaml
from metrics_book.project.app_files import load_app_files
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.pages import load_shell, page_parameter
from metrics_book.project.parts import (
    FRONT_SCREENS,
    NAV,
    nav_definition,
    screen_choices,
)
from metrics_book.project.ui import LINK_KINDS, SECTIONS, ui_problems

FILE = "shell.yml"
CODES = (
    codes.SHELL_SECTION_UNKNOWN,
    codes.SHELL_SECTIONS_WITHOUT_UI,
    codes.SHELL_LINK_KIND_UNKNOWN,
    codes.SHELL_LINK_PLACEHOLDER,
    codes.SHELL_LINK_NOT_HTTPS,
    codes.USAGE,
    codes.REPOSITORY_NOT_FOUND,
    codes.PROJECT_UNUSABLE,
    codes.SYMLINK,
    codes.OUTSIDE_PROJECT,
)
KINDS = "; ".join(
    f"{kind} uses {', '.join('{' + name + '}' for name in names)}"
    for kind, (names, _) in LINK_KINDS.items()
)
SECTION_LIST = ", ".join(SECTIONS)

app = typer.Typer(
    no_args_is_help=True,
    help=(
        "Say which sections of the web app this project serves, and where links "
        "go when our screen for a resource is off. The API, MCP and docs stay up "
        "either way. mb shell parts lists the parts of the screen (parts in "
        "shell.yml). The other commands edit the ui block of shell.yml and keep "
        "the rest of the "
        f"file as it is. Sections: {SECTION_LIST}. Link kinds: {KINDS}. "
        "Example: mb shell sections off catalog, then mb shell links set metric "
        "'https://bi.example.com/m/{dataset}/{name}'."
    ),
)
sections_app = typer.Typer(
    no_args_is_help=True,
    help=f"Turn sections off or on. Sections: {SECTION_LIST}.",
)
links_app = typer.Typer(
    no_args_is_help=True,
    help=(
        "Say where a link goes while our screen for its resource is off: an "
        f"absolute https template. Kinds: {KINDS}."
    ),
)
app.add_typer(sections_app, name="sections")
app.add_typer(links_app, name="links")

Change = Callable[[dict[str, Any]], None]


def _root() -> Path:
    try:
        return find_root()
    except ProjectError as error:
        raise project_unusable(error) from error


def _document(text: str) -> dict[str, Any]:
    try:
        document = parse_yaml(FILE, text) or {}
    except ProjectError as error:
        raise project_unusable(error, field=FILE) from error
    if not isinstance(document, dict) or not isinstance(document.get("ui", {}), dict):
        raise project_unusable(
            ProjectError(f"{FILE}: must be a mapping, and ui a mapping"), field=FILE
        )
    return document


def _unknown(value: str, what: str, known: tuple[str, ...] | list[str]) -> RefusalError:
    near = difflib.get_close_matches(value, list(known), 1, 0)
    return refuse(
        codes.SHELL_SECTION_UNKNOWN
        if what == "section"
        else codes.SHELL_LINK_KIND_UNKNOWN,
        f"A {what} is one of: {', '.join(known)}",
        field=what,
        value=value,
        suggestion=near[0],
    )


def _block(ui: dict[str, Any]) -> list[str]:
    lines = ["ui:"]
    if "enabled" in ui:
        lines.append(f"  enabled: {json.dumps(ui['enabled'])}")
    if "sections" in ui:
        lines += ["  sections:", f"    off: [{', '.join(ui['sections']['off'])}]"]
    if "links" in ui:
        lines.append("  links:")
        lines += [
            f"    {kind}: {json.dumps(template)}"
            for kind, template in ui["links"].items()
        ]
    return lines


def _end(node: Node) -> int:
    """The line after a node's last character. A block collection's own end
    is the next key, past any comment between them, so its last value's end
    is taken instead."""
    while (
        isinstance(node, MappingNode | SequenceNode)
        and node.value
        and not node.flow_style
    ):
        last = node.value[-1]
        node = last[1] if isinstance(node, MappingNode) else last
    mark = node.end_mark
    return mark.line + 1 if mark.column > 0 else mark.line


def _span(text: str) -> tuple[int, int, str, list[str]] | None:
    """Where the top-level ui key is: its first line, the line after its last,
    the comment on its own line, and the comment lines written inside it."""
    document = yaml.compose(text)
    if not isinstance(document, MappingNode):
        return None
    lines = text.splitlines(keepends=True)
    for key, value in document.value:
        if key.value != "ui":
            continue
        start = key.start_mark.line
        end = max(start + 1, _end(value))
        head = lines[start].rstrip("\r\n")
        comment = head[head.index("#") :] if "#" in head else ""
        inner = [
            line.rstrip("\r\n")
            for line in lines[start + 1 : end]
            if line.lstrip().startswith("#")
        ]
        return start, end, comment, inner
    return None


def _splice(text: str, ui: dict[str, Any]) -> str:
    """The text with the ui block replaced by `ui`, or left out when empty.
    Everything outside the block is kept byte for byte; comments written
    inside it move to just under `ui:`."""
    span = _span(text)
    lines = text.splitlines(keepends=True)
    if span is None:
        if not ui:
            return text
        tail = text if not text or text.endswith("\n") else text + "\n"
        return tail + "".join(f"{line}\n" for line in _block(ui))
    start, end, comment, inner = span
    if not ui:
        return "".join(lines[:start] + lines[end:])
    block = _block(ui)
    block[0] += f" {comment}" if comment else ""
    block[1:1] = inner
    return (
        "".join(lines[:start])
        + "".join(f"{line}\n" for line in block)
        + "".join(lines[end:])
    )


def _normal(ui: dict[str, Any]) -> None:
    """Leave out what is the default, so a default project stays clean."""
    if ui.get("enabled") is True:
        del ui["enabled"]
    if not ui.get("sections", {}).get("off"):
        ui.pop("sections", None)
    if not ui.get("links"):
        ui.pop("links", None)


def _refusals(document: dict[str, Any]) -> list[Refusal]:
    return [
        Refusal(
            problem.code,
            ".".join(str(part) for part in problem.where),
            problem.value
            if isinstance(problem.value, str)
            else json.dumps(problem.value),
            problem.rule,
            problem.suggestion,
        )
        for problem in ui_problems(document)
    ]


def _apply(command: str, change: Change, dry_run: bool, json_output: bool) -> NoReturn:
    """Give `change` the ui block to edit, check the result with the D6 rules,
    write it unless --dry-run, and say what changed."""
    root = _root()
    path = root / FILE
    text = path.read_text(newline="") if path.is_file() else ""
    document = _document(text)
    before: dict[str, Any] = document.get("ui") or {}
    ui = json.loads(json.dumps(before))
    change(ui)
    _normal(ui)
    shown = {"file": FILE, "before": before or None, "after": ui or None}
    after = {key: value for key, value in document.items() if key != "ui"}
    if ui:
        after["ui"] = ui
    if refusals := _refusals(after):
        raise RefusalError(refusals, details=shown)
    # A block that already reads the same is left as written.
    new = text if ui == before else _splice(text, ui)
    diff = "".join(
        difflib.unified_diff(
            text.splitlines(True), new.splitlines(True), fromfile=FILE, tofile=FILE
        )
    )
    changed = (FILE,) if new != text else ()
    if changed and _document(new) != after:
        raise project_unusable(
            ProjectError(
                f"{FILE}: the ui block could not be rewritten without changing "
                "the rest of the file; edit the ui block by hand"
            ),
            field=FILE,
        )
    if changed and not dry_run:
        safe_write(root, path, new.encode())
    emit(
        f"shell {command}",
        Result(
            changed=() if dry_run else changed,
            details={**shown, "dry_run": dry_run, "diff": diff},
        ),
        json_output=json_output,
        text=diff or "Nothing to change.",
    )


def _sections(names: list[str]) -> list[str]:
    for name in names:
        if name not in SECTIONS:
            raise _unknown(name, "section", SECTIONS)
    return names


def _kind(kind: str) -> str:
    if kind not in LINK_KINDS:
        raise _unknown(kind, "link kind", list(LINK_KINDS))
    return kind


@app.command("ui")
@refusing("shell ui", CODES)
def ui_command(
    state: Annotated[str, typer.Argument(help="on or off.")],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Serve the web app (on, the default) or none of its screens (off).

    The API, MCP and docs stay up. Off is refused while sections are listed off,
    because nothing is served then (shell.sections_without_ui): run
    mb shell sections on first. On writes no ui block.

    Example: mb shell ui off --dry-run --json
    """
    if state not in ("on", "off"):
        raise refuse(
            codes.USAGE,
            "state is on or off",
            field="state",
            value=state,
            suggestion="mb shell ui on, or mb shell ui off",
            exit_code=2,
        )

    def change(ui: dict[str, Any]) -> None:
        ui["enabled"] = state == "on"

    _apply(f"ui {state}", change, dry_run, json_output)


@sections_app.command(
    "off",
    help=(
        f"Stop serving sections of the web app. Sections: {SECTION_LIST}. "
        "Groups and the home stay as written: the API still serves them to a "
        "custom frontend. A link into a section that is off goes to the kind's "
        "template (mb shell links set), or there is none. Example: mb shell "
        "sections off catalog reports --dry-run. " + EXIT_CODES
    ),
)
@refusing("shell sections off", CODES)
def sections_off(
    names: Annotated[list[str], typer.Argument(help=f"Sections: {SECTION_LIST}.")],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    wanted = _sections(names)

    def change(ui: dict[str, Any]) -> None:
        off = {*ui.get("sections", {}).get("off", []), *wanted}
        ui["sections"] = {"off": [each for each in SECTIONS if each in off]}

    _apply("sections off", change, dry_run, json_output)


@sections_app.command(
    "on",
    help=(
        f"Serve sections again. Sections: {SECTION_LIST}. Turning the last one "
        "on drops sections. Example: mb shell sections on catalog. " + EXIT_CODES
    ),
)
@refusing("shell sections on", CODES)
def sections_on(
    names: Annotated[list[str], typer.Argument(help=f"Sections: {SECTION_LIST}.")],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    wanted = _sections(names)

    def change(ui: dict[str, Any]) -> None:
        kept = [e for e in ui.get("sections", {}).get("off", []) if e not in wanted]
        ui["sections"] = {"off": kept}

    _apply("sections on", change, dry_run, json_output)


@links_app.command(
    "set",
    help=(
        "Set where a link of one kind points while our screen for it is off, "
        f"an absolute https URL. Each kind uses exactly its placeholders: {KINDS}. "
        "With --none the link is null: alerts and answers carry no link for that "
        "kind, as when the kind is left out. "
        "Example: mb shell links set metric "
        "'https://bi.example.com/m/{dataset}/{name}'. " + EXIT_CODES
    ),
)
@refusing("shell links set", CODES)
def links_set(
    kind: Annotated[str, typer.Argument(help=f"One of: {', '.join(LINK_KINDS)}.")],
    template: Annotated[
        str | None, typer.Argument(help="An absolute https URL with placeholders.")
    ] = None,
    none: Annotated[
        bool, typer.Option("--none", help="Write null: no link, on purpose.")
    ] = False,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    if (template is None) == (not none):
        raise refuse(
            codes.USAGE,
            "give a template, or --none, not both and not neither",
            field="template",
            value=template,
            suggestion=f"mb shell links set {kind} <template>, or --none",
            exit_code=2,
        )

    def change(ui: dict[str, Any]) -> None:
        ui.setdefault("links", {})[kind] = None if none else template

    _apply("links set", change, dry_run, json_output)


@links_app.command("unset")
@refusing("shell links unset", CODES)
def links_unset(
    kind: Annotated[str, typer.Argument(help=f"One of: {', '.join(LINK_KINDS)}.")],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Remove a kind's link; the last one removes links.

    Example: mb shell links unset metric
    """
    _kind(kind)

    def change(ui: dict[str, Any]) -> None:
        ui.get("links", {}).pop(kind, None)

    _apply("links unset", change, dry_run, json_output)


@app.command("parts")
@refusing(
    "shell parts",
    (
        codes.REPOSITORY_NOT_FOUND,
        codes.PROJECT_UNUSABLE,
        codes.SYMLINK,
        codes.OUTSIDE_PROJECT,
    ),
)
def parts_command(json_output: JsonOption = False) -> None:
    """List each part of the screen, what the project chose and what else it could.

    Reads parts in shell.yml and changes nothing: edit the file to choose, then
    run mb check. A part with chosen null is ours. pages and app_screens are what
    a front screen may name. See mb help parts.

    Example: mb shell parts --json
    """
    root = _root()
    try:
        chosen: dict[str, Any] = load_shell(root).get("parts", {})
        apps = load_app_files(root)
        names = sorted(
            path.relative_to(root / "pages").with_suffix("").as_posix()
            for path in definition_inputs(root, "pages")
        )
        # A page for one entity has none to open at a front screen.
        pages = [name for name in names if not page_parameter(name, names)]
    except ProjectError as error:
        raise project_unusable(error) from error
    nav = nav_definition()
    nav_choices = {
        "template": nav["templates"],
        "settings": {name: each["of"] for name, each in nav["settings"].items()},
    }
    parts = [
        {"part": NAV, "chosen": chosen.get(NAV), "choices": nav_choices},
        *(
            {
                "part": name,
                "chosen": chosen.get(name),
                "choices": {"screen": ["{page}", "{app, screen}"]},
            }
            for name in FRONT_SCREENS
        ),
    ]
    app_screens = [
        {"app": each.name, "screen": screen}
        for each in apps
        for screen in each.document["screens"]
    ]
    lines = [
        f"{each['part']}: "
        + ("ours" if each["chosen"] is None else json.dumps(each["chosen"]))
        for each in parts
    ]
    lines += [
        "",
        f"nav takes template {', '.join(nav['templates'])} and settings "
        f"{', '.join(nav['settings'])} (mb help parts nav)",
        *(screen_choices(name) for name in FRONT_SCREENS),
        "pages: " + (", ".join(pages) or "none"),
        "app screens: "
        + (", ".join(f"{e['app']}/{e['screen']}" for e in app_screens) or "none"),
    ]
    emit(
        "shell parts",
        Result(details={"parts": parts, "pages": pages, "app_screens": app_screens}),
        json_output=json_output,
        text="\n".join(lines),
    )
