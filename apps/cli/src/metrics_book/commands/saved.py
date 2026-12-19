import json
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.client import ApiClient, remote_client
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.people_content import (
    folder_paths,
    read,
    resolve_folder,
    table,
    write,
)

SAVED_CODES = (codes.USAGE, *codes.REMOTE_CODES, *codes.SAVED_CODES)
KINDS = "metric, page, report, dataset, model, source or term"
KindArgument = Annotated[str, typer.Argument(help=f"What to save: {KINDS}.")]
TargetArgument = Annotated[
    str,
    typer.Argument(
        help="Its bare name: dataset.metric, a page path, x.html, a dataset, "
        "a dbt model or a term."
    ),
]
FolderOption = Annotated[
    str | None,
    typer.Option(
        "--folder",
        help='Your folder, by id or path such as "Q4 review/Board pack". '
        "Leave it out, or give /, for the top level.",
    ),
]

app = typer.Typer(
    invoke_without_command=True,
    help=(
        "Your space, pins and sections (saved folders): list them, file "
        "resources in sections, pin them. Uses your own sign-in."
    ),
)
folder = typer.Typer(help="Make, rename, move and delete your saved folders.")
app.add_typer(folder, name="folder")


def _answer(name: str, result: Result, json_output: bool, text: str = "") -> None:
    emit(name, result, json_output=json_output, text=text or _diff_text(result))


def _diff_text(result: Result) -> str:
    diff = result.details.get("diff")
    if isinstance(diff, str):
        return diff
    changes = result.details.get("changes")
    if isinstance(changes, list):
        return "\n".join(
            f"{each['operation']} {each['target']}"
            for each in changes
            if isinstance(each, dict)
        )
    return ""


def _listing(client: ApiClient) -> Result:
    pins = read(client, "list_pins")
    saved = read(client, "list_saved")
    pin_data = pins.details["data"]
    saved_data = saved.details["data"]
    assert isinstance(pin_data, dict) and isinstance(saved_data, dict)
    saved.details["data"] = {
        "pins": pin_data.get("items", []),
        "pins_revision": pin_data.get("revision"),
        **saved_data,
    }
    return saved


def _listing_text(data: JsonObject) -> str:
    folders = data.get("folders")
    items = data.get("items")
    pins = data.get("pins")
    assert isinstance(folders, list) and isinstance(items, list)
    assert isinstance(pins, list)
    paths = folder_paths(folders)
    lines = [
        "Pinned (on your home)",
        table(
            ["KIND", "TARGET", "STATE"],
            [
                [each.get("kind"), each.get("target"), each.get("state")]
                for each in pins
                if isinstance(each, dict)
            ],
        )
        if pins
        else "  none",
        "",
        "Folders",
        table(
            ["FOLDER", "ITEMS", "ID"],
            [
                [paths.get(str(each.get("id")), ""), each.get("count"), each.get("id")]
                for each in sorted(
                    (e for e in folders if isinstance(e, dict)),
                    key=lambda e: paths.get(str(e.get("id")), ""),
                )
            ],
        )
        if folders
        else "  none",
        "",
        "Saved items",
        table(
            ["KIND", "TARGET", "FOLDER", "STATE"],
            [
                [
                    each.get("kind"),
                    each.get("target"),
                    paths.get(str(each.get("folder_id")), "(top level)"),
                    each.get("state"),
                ]
                for each in items
                if isinstance(each, dict)
            ],
        )
        if items
        else "  none",
    ]
    return "\n".join(lines)


@app.callback()
@refusing("saved", SAVED_CODES)
def saved(
    ctx: typer.Context, url: UrlOption = None, json_output: JsonOption = False
) -> None:
    """List your pins, folders and saved items; hidden targets are left out.

    Example: mb saved --json
    """
    if ctx.invoked_subcommand is not None:
        return
    result = _listing(remote_client(url))
    data = result.details["data"]
    assert isinstance(data, dict)
    _answer("saved", result, json_output, _listing_text(data))


def _dicts(value: object) -> list[JsonObject]:
    return (
        [each for each in value if isinstance(each, dict)]
        if isinstance(value, list)
        else []
    )


def _values(rows: list[JsonObject]) -> list[JsonValue]:
    values: list[JsonValue] = []
    values.extend(rows)
    return values


def _order(row: JsonObject, then: str) -> tuple[int, str]:
    position = row.get("position")
    return (position if isinstance(position, int) else 0, str(row.get(then, "")))


def _space(saved: JsonObject) -> JsonObject:
    """The space as the web draws it: sections in order, each with its items in
    order and its sub-sections, then what sits in no section."""
    folders = _dicts(saved.get("folders"))
    items = _dicts(saved.get("items"))

    def items_in(folder: object) -> list[JsonObject]:
        own = [each for each in items if each.get("folder_id") == folder]
        return sorted(
            own,
            key=lambda each: _order(each, "created_at"),
        )

    def section(folder: JsonObject) -> JsonObject:
        kids = sorted(
            (each for each in folders if each.get("parent_id") == folder.get("id")),
            key=lambda each: _order(each, "name"),
        )
        return {
            "id": folder.get("id"),
            "name": folder.get("name"),
            "items": _values(items_in(folder.get("id"))),
            "sections": _values([section(kid) for kid in kids]),
        }

    top = sorted(
        (each for each in folders if each.get("parent_id") is None),
        key=lambda each: _order(each, "name"),
    )
    return {
        "sections": _values([section(each) for each in top]),
        "unsorted": _values(items_in(None)),
    }


def _item_line(item: JsonObject) -> str:
    block = item.get("block")
    where = ""
    if isinstance(block, dict):
        filters = block.get("filters")
        kept = (
            "the page's filters"
            if not isinstance(filters, dict)
            else ", ".join(f"{k}={v}" for k, v in filters.items()) or "no filters"
        )
        where = f"  ({block.get('page')} {block.get('place')}, {kept})"
    said = {"ok": "", "hidden": "  [hidden for you]"}
    state = said.get(str(item.get("state")), "  [no longer available]")
    return f"{item.get('kind')}  {item.get('label')}{where}{state}"


def _space_text(space: JsonObject) -> str:
    lines: list[str] = []

    def write_section(section: JsonObject, depth: int) -> None:
        indent = "  " * depth
        lines.append(f"{indent}{section.get('name')}")
        own = _dicts(section.get("items"))
        lines.extend(f"{indent}  {_item_line(each)}" for each in own)
        if not own and not section.get("sections"):
            lines.append(f"{indent}  (empty)")
        for kid in _dicts(section.get("sections")):
            write_section(kid, depth + 1)

    for each in _dicts(space.get("sections")):
        write_section(each, 0)
    unsorted = space.get("unsorted")
    if isinstance(unsorted, list) and unsorted:
        write_section({"name": "Not in a section", "items": unsorted}, 0)
    return (
        "\n".join(lines)
        or "Your space is empty. Make a section with mb saved folder create."
    )


@app.command("space")
@refusing("saved space", SAVED_CODES)
def space(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Your space as the web shows it: your sections in order, each with its
    items (pages, reports, metrics and page blocks) and sub-sections. A block
    names its page, its place and the filters it keeps; one you can no longer
    read is left out.

    Example: mb saved space --json
    """
    result = read(remote_client(url), "list_saved")
    data = result.details["data"]
    assert isinstance(data, dict)
    shaped = _space(data)
    result.details["data"] = shaped
    _answer("saved space", result, json_output, _space_text(shaped))


@app.command("add")
@refusing("saved add", SAVED_CODES)
def add(
    kind: KindArgument,
    target: TargetArgument,
    folder: FolderOption = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Save a resource, optionally in a folder. A saved item sits in one folder.

    Example: mb saved add metric sales.net_sales --folder "Q4 review/Board pack" --json
    """
    _save("saved add", kind, target, folder, url, dry_run, json_output)


@app.command("move")
@refusing("saved move", SAVED_CODES)
def move(
    kind: KindArgument,
    target: TargetArgument,
    folder: Annotated[
        str,
        typer.Option(
            "--folder", help="The folder to move it to, by id or path; / is the top."
        ),
    ],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Move a saved resource to another folder, or to the top level with /.

    Example: mb saved move metric sales.net_sales --folder "Q4 review" --json
    """
    _save("saved move", kind, target, folder, url, dry_run, json_output)


def _save(
    name: str,
    kind: str,
    target: str,
    folder_spec: str | None,
    url: str | None,
    dry_run: bool,
    json_output: bool,
) -> None:
    client = remote_client(url)
    folder_id = None if folder_spec is None else resolve_folder(client, folder_spec)
    body: JsonObject = {"kind": kind, "target": target, "folder_id": folder_id}
    _answer(
        name,
        write(
            client,
            "save_item",
            target=f"saved/{kind}/{target}",
            change="update" if name == "saved move" else "create",
            body=body,
            dry_run=dry_run,
            preview={**body, "folder": folder_spec or "/"},
        ),
        json_output,
    )


@app.command("remove")
@refusing("saved remove", SAVED_CODES)
def remove(
    kind: KindArgument,
    target: TargetArgument,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Remove a resource from your saved items. It stays pinned if it was.

    Example: mb saved remove metric sales.net_sales --json
    """
    _answer(
        "saved remove",
        write(
            remote_client(url),
            "remove_saved_item",
            target=f"saved/{kind}/{target}",
            change="delete",
            parameters={"kind": kind, "target": target},
            dry_run=dry_run,
            preview={"kind": kind, "target": target},
        ),
        json_output,
    )


@app.command("pin")
@refusing("saved pin", SAVED_CODES)
def pin(
    kind: KindArgument,
    target: TargetArgument,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Pin a resource to your home. Pinning and filing in a folder are independent.

    Example: mb saved pin metric sales.net_sales --json
    """
    body: JsonObject = {"kind": kind, "target": target}
    _answer(
        "saved pin",
        write(
            remote_client(url),
            "add_pin",
            target=f"pins/{kind}/{target}",
            change="create",
            body=body,
            dry_run=dry_run,
            preview=body,
        ),
        json_output,
    )


@app.command("unpin")
@refusing("saved unpin", SAVED_CODES)
def unpin(
    kind: KindArgument,
    target: TargetArgument,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Unpin a resource from your home. A saved copy stays in its folder.

    Example: mb saved unpin metric sales.net_sales --json
    """
    _answer(
        "saved unpin",
        write(
            remote_client(url),
            "remove_pin",
            target=f"pins/{kind}/{target}",
            change="delete",
            parameters={"kind": kind, "target": target},
            dry_run=dry_run,
            preview={"kind": kind, "target": target},
        ),
        json_output,
    )


@folder.command("create")
@refusing("saved folder create", SAVED_CODES)
def folder_create(
    name: Annotated[str, typer.Argument(help="The new folder's name.")],
    parent: Annotated[
        str | None,
        typer.Option("--parent", help="The parent folder, by id or path."),
    ] = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Make a folder, at the top level or inside --parent. Folders nest three deep.

    Example: mb saved folder create "Board pack" --parent "Q4 review" --json
    """
    client = remote_client(url)
    parent_id = None if parent is None else resolve_folder(client, parent)
    body: JsonObject = {"name": name, "parent_id": parent_id}
    _answer(
        "saved folder create",
        write(
            client,
            "create_saved_folder",
            target=f"saved/folder/{name}",
            change="create",
            body=body,
            dry_run=dry_run,
            preview={**body, "parent": parent or "/"},
        ),
        json_output,
    )


@folder.command("rename")
@refusing("saved folder rename", SAVED_CODES)
def folder_rename(
    folder_spec: Annotated[str, typer.Argument(metavar="FOLDER", help="Id or path.")],
    name: Annotated[str, typer.Argument(help="The new name.")],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Rename a folder. Names are unique inside their parent.

    Example: mb saved folder rename "Q4 review" "Q4 board review" --json
    """
    client = remote_client(url)
    folder_id = resolve_folder(client, folder_spec)
    body: JsonObject = {"name": name}
    _answer(
        "saved folder rename",
        write(
            client,
            "update_saved_folder",
            target=f"saved/folder/{folder_spec}",
            change="update",
            path_parameters={"id": folder_id or ""},
            body=body,
            dry_run=dry_run,
            preview={"folder": folder_spec, **body},
        ),
        json_output,
    )


@folder.command("move")
@refusing("saved folder move", SAVED_CODES)
def folder_move(
    folder_spec: Annotated[str, typer.Argument(metavar="FOLDER", help="Id or path.")],
    parent: Annotated[
        str,
        typer.Option("--parent", help="The new parent, by id or path; / is the top."),
    ],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Move a folder under another, or to the top level with --parent /.

    Example: mb saved folder move "Board pack" --parent "Q4 review" --json
    """
    client = remote_client(url)
    folder_id = resolve_folder(client, folder_spec)
    body: JsonObject = {"parent_id": resolve_folder(client, parent)}
    _answer(
        "saved folder move",
        write(
            client,
            "update_saved_folder",
            target=f"saved/folder/{folder_spec}",
            change="update",
            path_parameters={"id": folder_id or ""},
            body=body,
            dry_run=dry_run,
            preview={"folder": folder_spec, "parent": parent},
        ),
        json_output,
    )


@folder.command("delete")
@refusing("saved folder delete", SAVED_CODES)
def folder_delete(
    folder_spec: Annotated[str, typer.Argument(metavar="FOLDER", help="Id or path.")],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Delete a folder; its items and sub-folders move to its parent.

    The answer carries `undo`; give it to `mb saved folder restore`.

    Example: mb saved folder delete "Q4 review" --dry-run --json
    """
    client = remote_client(url)
    folder_id = resolve_folder(client, folder_spec)
    _answer(
        "saved folder delete",
        write(
            client,
            "delete_saved_folder",
            target=f"saved/folder/{folder_spec}",
            change="delete",
            path_parameters={"id": folder_id or ""},
            dry_run=dry_run,
            preview={"folder": folder_spec},
        ),
        json_output,
    )


def _undo(argument: str | None, undo_file: typer.FileText | None) -> JsonObject:
    if (argument is None) == (undo_file is None):
        raise refuse(
            codes.USAGE,
            "Give the delete's undo as an argument or with --undo-file, not both "
            "and not neither.",
            field="undo",
            suggestion="Pass the undo JSON, or --undo-file - to read it from "
            "standard input.",
            exit_code=2,
        )
    try:
        text = argument if argument is not None else _read(undo_file)
        document = json.loads(text)
    except (OSError, UnicodeError, ValueError):
        raise refuse(
            codes.USAGE,
            "The undo is not readable JSON.",
            field="undo",
            suggestion="Pass the `undo` object that `mb saved folder delete --json` "
            "returned.",
            exit_code=2,
        ) from None
    # Accept the undo itself, the delete's answer, or the whole --json document.
    for _level in range(2):
        if isinstance(document, dict) and "undo" in document:
            document = document["undo"]
        elif isinstance(document, dict) and isinstance(document.get("data"), dict):
            document = document["data"]
    if not isinstance(document, dict) or "folder" not in document:
        raise refuse(
            codes.USAGE,
            "That JSON is not a folder delete's undo.",
            field="undo",
            suggestion="Pass the `undo` object that `mb saved folder delete --json` "
            "returned.",
            exit_code=2,
        )
    return document


def _read(undo_file: typer.FileText | None) -> str:
    assert undo_file is not None
    return undo_file.read()


@folder.command("restore")
@refusing("saved folder restore", SAVED_CODES)
def folder_restore(
    undo: Annotated[
        str | None,
        typer.Argument(
            metavar="[UNDO_JSON]",
            help="The `undo` from the delete's answer, as JSON.",
        ),
    ] = None,
    undo_file: Annotated[
        typer.FileText | None,
        typer.Option(
            "--undo-file", help="Read the undo JSON from a file; - is standard input."
        ),
    ] = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Put a deleted folder back, with its items and sub-folders, from its undo.

    The api refuses with saved.restore_conflict when something changed since the
    delete. The folder gets a new id.

    Example: mb saved folder restore --undo-file undo.json --json
    """
    body: JsonObject = {"undo": _undo(undo, undo_file)}
    undone = body["undo"]
    assert isinstance(undone, dict) and isinstance(undone["folder"], dict)
    name = undone["folder"].get("name")
    _answer(
        "saved folder restore",
        write(
            remote_client(url),
            "restore_saved_folder",
            target=f"saved/folder/{name}",
            change="create",
            body=body,
            dry_run=dry_run,
            preview={"folder": name},
        ),
        json_output,
    )
