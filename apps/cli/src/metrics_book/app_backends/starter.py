"""`mb apps new`: the file that declares an app, and the starter it can begin as
(examples/app-starter), with the app's own name in place of the example's."""

import os
import secrets
import shutil
from dataclasses import dataclass
from pathlib import Path

from metrics_book import __version__
from metrics_book.assets.public_documents import (
    APP_STARTER,
    APP_STARTER_FILES,
    public_document,
)
from metrics_book.brand.assets import safe_write
from metrics_book.output import codes
from metrics_book.output.dry_run import compare
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import ProjectError, parse_yaml, validate
from metrics_book.project.app_files import (
    FOLDER,
    NAME,
    SCHEMA,
    AppFile,
    app_file_problems,
    load_app_files,
)

DECLARATION = "project/apps/app_starter.yml"
CODEOWNERS = "project/CODEOWNERS"
EXAMPLE_ORIGIN = "https://app-starter.example.com"
EXAMPLE_OWNER = "owner@example.com"
# Said to who reads the example, and not to who has a copy.
COPY_ME = (
    "Copy it with `mb apps new purchasing --starter ../purchasing`, which fills in "
    "the name. Then change it into your app.\n\n"
)
WORKSPACE_PACKAGE = '"@metrics-book/app": "workspace:*"'


@dataclass(frozen=True)
class NewApp:
    name: str
    declaration: str
    owner_lines: tuple[str, ...]
    starter: dict[str, bytes]


def host_label(name: str) -> str:
    """An app's name as a part of a host name, which has no underscore."""
    return name.replace("_", "-")


def _source(name: str) -> str:
    return public_document(f"{APP_STARTER}/{name}").read_text(encoding="utf-8")


def new_app(name: str, *, origin: str | None, owner: str | None) -> NewApp:
    if not NAME.fullmatch(name):
        raise refuse(
            codes.APPS_INVALID,
            "An app is named in snake_case: lowercase letters, digits and _",
            field="name",
            value=name,
            suggestion="mb apps new purchasing",
            exit_code=2,
        )

    def named(text: str) -> str:
        return (
            text.replace("app_starter", name)
            .replace("app-starter", host_label(name))
            .replace("App starter", name.replace("_", " ").capitalize())
        )

    declaration = named(_source(DECLARATION))
    if origin is not None:
        declaration = declaration.replace(named(EXAMPLE_ORIGIN), origin)
    if owner is not None:
        declaration = declaration.replace(EXAMPLE_OWNER, owner)
    starter = {
        each: named(
            _source(each)
            .replace(COPY_ME, "")
            .replace(WORKSPACE_PACKAGE, f'"@metrics-book/app": "{__version__}"')
        ).encode()
        for each in APP_STARTER_FILES
        if not each.startswith("project/")
    }
    lines = tuple(line for line in _source(CODEOWNERS).splitlines() if line)
    return NewApp(name, declaration, lines, starter)


def _check(root: Path, app: NewApp) -> None:
    """The rules of `mb check` on the new file, before anything is written."""
    relative = f"{FOLDER}/{app.name}.yml"
    path = root / relative
    if path.exists() or path.is_symlink():
        raise refuse(
            codes.APPS_EXISTS,
            f"{relative} declares this app already",
            field="name",
            value=app.name,
            suggestion=f"Change {relative}, or give the new app another name.",
        )
    try:
        document = parse_yaml(relative, app.declaration)
        validate(relative, document, SCHEMA)
        existing = load_app_files(root)
    except ProjectError as error:
        raise refuse(
            codes.APPS_INVALID,
            str(error),
            field=error.field or relative,
            value=error.value,
            suggestion=error.suggestion or "Correct the value, then run it again.",
        ) from error
    made = AppFile(app.name, path, document, app.declaration)
    refusals = [
        Refusal(
            each.code,
            ": ".join(filter(None, (relative, each.field))),
            each.value,
            each.rule,
            each.suggestion,
        )
        for each in app_file_problems(root, (*existing, made), ())
        if each.path == path and each.severity == "error"
    ]
    if refusals:
        raise RefusalError(refusals)


def _check_folder(folder: Path) -> None:
    if folder.is_symlink() or (
        folder.exists() and (not folder.is_dir() or any(folder.iterdir()))
    ):
        raise refuse(
            codes.APPS_STARTER_FOLDER,
            "The starter goes to a folder that is new or empty",
            field="--starter",
            value=str(folder),
            suggestion="Name a folder that does not exist yet.",
        )


def write_app(
    root: Path, app: NewApp, starter: Path | None, *, dry_run: bool
) -> tuple[tuple[str, ...], str]:
    """The files that change, the starter's under `starter` as it was given, and
    their diff. All of them are written, or none."""
    _check(root, app)
    folder = None if starter is None else Path(os.path.abspath(starter))
    if folder is not None:
        _check_folder(folder)
    declaration = root / FOLDER / f"{app.name}.yml"
    files = {f"{FOLDER}/{app.name}.yml": app.declaration.encode()}
    if starter is not None:
        files |= {
            (starter / each).as_posix(): app.starter[each] for each in app.starter
        }
    changed, diff = compare({}, files)
    if dry_run:
        return changed, diff
    if folder is None:
        safe_write(root, declaration, app.declaration.encode())
        return changed, diff
    folder.parent.mkdir(parents=True, exist_ok=True)
    # Whole beside its place first, so the folder is there with all of it or not.
    staged = folder.parent / f".{folder.name}-{secrets.token_hex(8)}"
    staged.mkdir()
    try:
        for name, data in app.starter.items():
            target = staged / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        safe_write(root, declaration, app.declaration.encode())
        try:
            staged.rename(folder)
        except OSError:
            declaration.unlink()
            raise
    finally:
        shutil.rmtree(staged, ignore_errors=True)
    return changed, diff
