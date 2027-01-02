"""The folders of a menu group in shell.yml: one level inside a group, each with
something in it, and every page once."""

from collections.abc import Iterator
from typing import Any

from metrics_book.output import codes
from metrics_book.project.pages import menu_entries

Wrong = tuple[tuple[str | int, ...], str, object, str, str]
"""Where it stands in shell.yml, the refusal's code, its value, its rule and
what to do about it."""


def _is_folder(entry: object) -> bool:
    return isinstance(entry, dict) and "folder" in entry


def folder_shape_problems(shell: object) -> list[Wrong]:
    """Each empty folder and each folder in a folder, in words of their own. The
    schema refuses both too, but only says that an entry fits none of its forms.
    It reads a file the schema has not passed, so it expects nothing of it."""
    found: list[Wrong] = []
    groups = shell.get("groups") if isinstance(shell, dict) else None
    for i, group in enumerate(groups if isinstance(groups, list) else ()):
        pages = group.get("pages") if isinstance(group, dict) else None
        for j, entry in enumerate(pages if isinstance(pages, list) else ()):
            if not _is_folder(entry):
                continue
            where = ("groups", i, "pages", j, "pages")
            inside = entry.get("pages")
            if inside == []:
                found.append(
                    (
                        where,
                        codes.PAGES_FOLDER_EMPTY,
                        entry["folder"],
                        "A folder holds at least one page, app or goals entry",
                        f"List a page under {entry['folder']}, or remove the folder",
                    )
                )
            found += [
                (
                    (*where, k, "folder"),
                    codes.PAGES_FOLDER_NESTED,
                    each["folder"],
                    "A folder holds pages, apps and goals, and no folder",
                    f"Move {each['folder']} out of {entry['folder']}, to the "
                    "pages of the group",
                )
                for k, each in enumerate(inside if isinstance(inside, list) else ())
                if _is_folder(each)
            ]
    return found


def menu_problems(shell: dict[str, Any]) -> Iterator[tuple[Wrong, str]]:
    """What the menu's groups may not hold, with its severity. A page twice in
    one group is a note where the group has no folder, since such a file passed
    before there were folders."""
    for i, group in enumerate(shell.get("groups", [])):
        folders: set[str] = set()
        for j, entry in enumerate(group["pages"]):
            if not _is_folder(entry):
                continue
            name = entry["folder"]
            where = ("groups", i, "pages", j, "folder")
            if group.get("book"):
                yield (
                    (
                        where,
                        codes.PAGES_FOLDER_IN_BOOK,
                        name,
                        "The book's guides are one list, under Guides and not in "
                        "the menu's groups",
                        f"List the guides of {name} in {group['name']} itself",
                    ),
                    "error",
                )
            if name in folders:
                yield (
                    (
                        where,
                        codes.PAGES_FOLDER_REPEATED,
                        name,
                        "A group names a folder once",
                        f"Put the pages of both in one folder {name}, or rename one",
                    ),
                    "error",
                )
            folders.add(name)
        listed: dict[tuple[str, ...], str | None] = {}
        for place, entry, folder in menu_entries(group):
            # An app's screens are places of their own, and no screen is its first.
            key = (
                ("page", entry)
                if isinstance(entry, str)
                else ("page", entry["page"])
                if "page" in entry
                else ("app", entry["app"], entry.get("screen", ""))
            )
            here = folder["folder"] if folder else None
            if key in listed:
                first = listed[key]
                yield (
                    (
                        ("groups", i, *place),
                        codes.PAGES_LISTED_TWICE,
                        "/".join(filter(None, key[1:])),
                        f"{group['name']} lists an entry once, in a folder or beside "
                        "them",
                        "Keep one: the first is "
                        + (f"in the folder {first}" if first else "in no folder"),
                    ),
                    "error" if folders else "warning",
                )
            else:
                listed[key] = here
