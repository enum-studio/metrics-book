"""mb layouts: the page layouts a project has, the core's and its own
(docs/specs/2026-12-18-page-layouts.md, L6). The files are the interface:
`new` writes the smallest one, and the other two read."""

import difflib
import json
import os
from pathlib import Path
from typing import Annotated, Any, Final

import typer
import yaml
from typer._click.core import Command, Context  # typer bundles click
from typer.core import TyperGroup
from typer.main import get_command

from metrics_book.brand.assets import safe_write
from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS
from metrics_book.layouts import NAMES, OPTIONS, core_layout
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, find_root
from metrics_book.project.layouts import (
    FOLDER,
    LAYOUT_CODES,
    NAME,
    Finding,
    layout_problems,
    load_layouts,
    pages_layouts,
    project_layouts,
)
from metrics_book.project.pages import load_pages, load_shell

PROJECT_CODES: Final = (
    codes.REPOSITORY_NOT_FOUND,
    codes.PROJECT_UNUSABLE,
    codes.SYMLINK,
    codes.OUTSIDE_PROJECT,
)
CONVENTION_CODES: Final = (
    codes.CONVENTIONS_INVALID,
    codes.CONVENTIONS_UNKNOWN,
    codes.CONVENTIONS_FIXED,
    codes.CONVENTIONS_CONFLICT,
    codes.CONVENTIONS_EXCEPTION_INVALID,
)


def _root() -> Path:
    try:
        return find_root()
    except ProjectError as error:
        raise project_unusable(error) from error


def _pages(root: Path) -> dict[str, list[str]]:
    """The pages that get each layout."""
    try:
        given = pages_layouts(load_pages(root), load_shell(root))
    except ProjectError as error:
        raise project_unusable(error) from error
    used: dict[str, list[str]] = {}
    for path, (name, _) in given.items():
        used.setdefault(name, []).append(path)
    return used


def _source(name: str) -> str:
    return "core" if name in NAMES else "project"


@refusing("layouts", PROJECT_CODES)
def listed(json_output: JsonOption = False) -> None:
    """List each page layout, the core's and the project's, and its pages.

    A layout says where each part of a page stands. A page gets the first of:
    its own `layout`, its menu group's in shell.yml, shell.yml's `layout`, and
    the core's standard. See mb help layouts.

    Example: mb layouts --json
    """
    root = _root()
    try:
        documents = {
            **{name: core_layout(name) for name in NAMES},
            **project_layouts(root),
        }
    except ProjectError as error:
        raise project_unusable(error) from error
    used = _pages(root)
    layouts = [
        {
            "name": name,
            "source": _source(name),
            "file": None if name in NAMES else f"{FOLDER}/{name}.yml",
            "label": document.get("label"),
            "extends": document.get("extends"),
            "pages": len(used.get(name, ())),
        }
        for name, document in documents.items()
    ]
    emit(
        "layouts",
        Result(details={"layouts": layouts}),
        json_output=json_output,
        text="\n".join(
            f"{each['name']}: {each['source']}"
            + (f", extends {each['extends']}" if each["extends"] else "")
            + f", {each['pages']} page{'' if each['pages'] == 1 else 's'}"
            for each in layouts
        ),
    )


class LayoutsGroup(TyperGroup):
    """mb layouts lists, beside its show and new leaves."""

    leaf: Command

    def make_context(
        self,
        info_name: str | None,
        args: list[str],  # click calls it by this name
        parent: Context | None = None,
        **extra: Any,
    ) -> Context:
        if all(each.startswith("-") and each != "--help" for each in args):
            return self.leaf.make_context(info_name, args, parent, **extra)
        return super().make_context(info_name, args, parent, **extra)


_listed = typer.Typer()
_listed.command()(listed)
LayoutsGroup.leaf = get_command(_listed)

app = typer.Typer(
    cls=LayoutsGroup,
    help=(
        "Say where each part of a page stands, in layouts/<name>.yml. mb layouts "
        "lists them, show prints one at its three widths and new starts one. See "
        "mb help layouts."
    ),
)


def _options() -> dict[str, dict[str, dict[str, object]]]:
    """Every option of every part, with the value nothing sets."""
    return {
        part: {
            option: {"values": list(values), "default": values[0]}
            for option, values in options.items()
        }
        for part, options in OPTIONS.items()
    }


def _refusal(finding: Finding) -> Refusal:
    where = ".".join(str(part) for part in finding.where)
    return Refusal(
        finding.code,
        f"{finding.file}:{where}" if where else finding.file,
        str(finding.value),
        finding.rule,
        finding.suggestion,
    )


@app.command("show")
@refusing("layouts show", (*PROJECT_CODES, *LAYOUT_CODES, *CONVENTION_CODES))
def show(
    name: Annotated[str, typer.Argument(help="A layout, the core's or yours.")],
    json_output: JsonOption = False,
) -> None:
    """Print one layout resolved: the desktop, tablet and phone widths, each
    written out, and each part's options with the default marked.

    A layout of yours that mb check refuses is refused here with the same codes.

    Example: mb layouts show fill --json
    """
    root = _root()
    try:
        documents = load_layouts(root)
    except ProjectError as error:
        raise project_unusable(error) from error
    loaded = load_conventions(root)
    found, definitions = layout_problems(
        {f"{FOLDER}/{each}.yml": document for each, document in documents.items()},
        loaded.conventions if loaded else DEFAULTS,
    )
    known = [*NAMES, *project_layouts(root)]
    if name not in known:
        raise refuse(
            codes.LAYOUTS_UNKNOWN,
            "A layout is a core layout or a file of layouts/",
            field="name",
            value=name,
            suggestion="mb layouts show "
            + difflib.get_close_matches(name, known, 1, 0)[0],
        )
    definition = definitions.get(name)
    document = core_layout(name) if name in NAMES else documents[name]
    shown: dict[str, object] = {
        "name": name,
        "source": _source(name),
        "file": None if name in NAMES else f"{FOLDER}/{name}.yml",
        "label": document.get("label"),
        "extends": document.get("extends"),
        "pages": _pages(root).get(name, []),
        "options": _options(),
        "layout_definition": definition,
    }
    if refused := [
        _refusal(each)
        for each in found
        if name not in NAMES and each.file == f"{FOLDER}/{name}.yml"
    ]:
        raise RefusalError(refused, details=shown)
    assert definition is not None
    head = f"{name}: {_source(name)}"
    if shown["extends"]:
        head += f", extends {shown['extends']}"
    options = [
        f"  {part}.{option}: "
        + " | ".join(json.dumps(value).strip('"') for value in values)
        for part, held in OPTIONS.items()
        for option, values in held.items()
    ]
    emit(
        "layouts show",
        Result(details=shown),
        json_output=json_output,
        text="\n".join(
            [
                head,
                yaml.safe_dump(definition["widths"], sort_keys=False).rstrip(),
                "options, the default first:",
                *options,
            ]
        ),
    )


@app.command("new")
@refusing(
    "layouts new",
    (
        *PROJECT_CODES,
        codes.LAYOUTS_NAME,
        codes.LAYOUTS_EXTENDS,
        codes.LAYOUTS_EXISTS,
    ),
)
def new(
    name: Annotated[str, typer.Argument(help="The file's name without .yml.")],
    extends: Annotated[
        str,
        typer.Option(
            "--extends", help=f"The core layout to start from: {', '.join(NAMES)}."
        ),
    ],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Write layouts/<name>.yml that extends a core layout and says nothing else.

    It starts as the core's layout and keeps the core's later fixes: add only
    what differs. Never overwrites a file and does not edit shell.yml or a page:
    it prints the line to add.

    Example: mb layouts new compact --extends standard --dry-run --json
    """
    root = _root()
    if not NAME.fullmatch(name) or name in NAMES:
        near = name.lower().removesuffix(".yml")
        near = "".join(c if c.isascii() and c.isalnum() else "_" for c in near)
        near = near.lstrip("_0123456789")[:28] or "page"
        raise refuse(
            codes.LAYOUTS_NAME,
            "A name is a lower case letter and up to 31 letters, digits, _ or -, "
            f"and not one of the core's: {', '.join(NAMES)}",
            field="name",
            value=name,
            suggestion=f"my_{near}" if near in NAMES else near,
            exit_code=2,
        )
    if extends not in NAMES:
        raise refuse(
            codes.LAYOUTS_EXTENDS,
            f"--extends names a core layout: {', '.join(NAMES)}",
            field="--extends",
            value=extends,
            suggestion=difflib.get_close_matches(extends, NAMES, 1, 0)[0],
            exit_code=2,
        )
    file = f"{FOLDER}/{name}.yml"
    path = root / file
    if os.path.lexists(path):
        raise refuse(
            codes.LAYOUTS_EXISTS,
            "A layout of yours is never overwritten",
            field="file",
            value=file,
            suggestion=f"Edit {file}, or choose another name",
        )
    content = f"extends: {extends}\n"
    if not dry_run:
        safe_write(root, path, content.encode())
    diff = "".join(
        difflib.unified_diff(
            [], content.splitlines(True), fromfile="/dev/null", tofile=file
        )
    )
    add = f"layout: {name}\n"
    emit(
        "layouts new",
        Result(
            changed=() if dry_run else (file,),
            details={"file": file, "add": add, "dry_run": dry_run, "diff": diff},
        ),
        json_output=json_output,
        text=(diff if dry_run else f"Wrote {file}\n")
        + "Add to a page file, or in shell.yml to a menu group or at the top for "
        f"every page, then run mb check:\n{add}",
    )
