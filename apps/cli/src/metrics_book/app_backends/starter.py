"""`mb apps new`: the file that declares an app, the files of its actions, and the
starter it can begin as (examples/app-starter), with the app's own name in place of
the example's."""

import json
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
from metrics_book.definition_digest import DIRECTORIES
from metrics_book.init.compose import project_compose
from metrics_book.output import codes
from metrics_book.output.dry_run import atomic_applied, compare
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import ProjectError, parse_stack, parse_yaml, validate
from metrics_book.project.app_files import (
    FOLDER,
    NAME,
    SCHEMA,
    AppFile,
    app_file_problems,
    load_app_files,
)
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.notification_operations import has_notifications

DECLARATION = "project/apps/app_starter.yml"
# One action for each operation of the example, by the operation's name.
OPERATIONS = ("receive_order", "send_order")
CODEOWNERS = "project/CODEOWNERS"
EXAMPLE_ORIGIN = "https://app-starter.example.com"
EXAMPLE_OWNER = "owner@example.com"
# Said to who reads the example, and not to who has a copy.
COPY_ME = (
    "Copy it with `mb apps new purchasing --starter ../purchasing`, which fills in "
    "the name. Then change it into your app.\n\n"
)
WORKSPACE_PACKAGE = '"@metrics-book/app": "workspace:*"'
# npm does not have the package yet (docs/decisions/release.md), so a copy takes it
# from a file beside its package.json and never asks npm for a name nobody published.
PACKAGE_FILE = f"metrics-book-app-{__version__}.tgz"
SECRETS = "secrets.yml"
COMPOSE = "compose.yml"


@dataclass(frozen=True)
class NewApp:
    name: str
    declaration: str
    # The text of each action, by its path in the project.
    actions: dict[str, str]
    owner_lines: tuple[str, ...]
    starter: dict[str, bytes]
    # As they were given, for the file to be read back against.
    origin: str | None = None
    owner: str | None = None

    @property
    def action_names(self) -> tuple[str, ...]:
        """The actions the app's file lists, one for each operation."""
        return tuple(Path(path).stem for path in self.actions)


def host_label(name: str) -> str:
    """An app's name as a part of a host name, which has no underscore."""
    return name.replace("_", "-")


def _source(name: str) -> str:
    return public_document(f"{APP_STARTER}/{name}").read_text(encoding="utf-8")


def _written(option: str, value: str) -> str:
    """A value that goes into the file as one line. A line break, which YAML has
    several of, could add a key nobody reads in the command."""
    if not value.isprintable():
        raise refuse(
            codes.APPS_INVALID,
            f"{option} is one line, with no control sign in it",
            field=option,
            value=ascii(value)[1:-1][:200],
            suggestion=f"Give {option} again without it.",
            exit_code=2,
        )
    return value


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
            .replace("APP_STARTER", name.upper())
            .replace("app-starter", host_label(name))
            .replace("App starter", name.replace("_", " ").capitalize())
        )

    declaration = named(_source(DECLARATION))
    if origin is not None:
        declaration = declaration.replace(
            named(EXAMPLE_ORIGIN), _written("--origin", origin)
        )
    if owner is not None:
        declaration = declaration.replace(EXAMPLE_OWNER, _written("--owner", owner))
    starter = {
        each: named(
            _source(each)
            .replace(COPY_ME, "")
            .replace(WORKSPACE_PACKAGE, f'"@metrics-book/app": "file:{PACKAGE_FILE}"')
        ).encode()
        for each in APP_STARTER_FILES
        if not each.startswith("project/")
    }
    lines = tuple(line for line in _source(CODEOWNERS).splitlines() if line)
    actions = {
        f"actions/{name}_{each}.yml": named(
            _source(f"project/actions/app_starter_{each}.yml")
        )
        for each in OPERATIONS
    }
    return NewApp(name, declaration, actions, lines, starter, origin, owner)


def feed_secret(name: str) -> str:
    """The secret an app's feeds are read with, as the feeds job looks it up."""
    return f"SOURCES__{name.upper()}__TOKEN"


def signing_secret(name: str) -> str:
    """The key calls to an app's operations are signed with, named as a
    connection's is."""
    return f"CONNECTION__{name.upper()}__SIGNING_KEY"


def _secret_entries(app: str) -> list[dict[str, object]]:
    """What secrets.yml lists for a new app. The values are a person's to set, here
    and in the app."""
    return [
        {
            "name": name,
            "used_by": ["jobs"],
            "description": description,
            # An app is declared before it runs: the job that needs one says when
            # it is missing.
            "required": False,
            "rotate_days": 180,
            "how_to_get": how_to_get,
        }
        for name, description, how_to_get in (
            (
                feed_secret(app),
                f"What the feeds of the app {app} are read with",
                "Make one with openssl rand -hex 32, and give the app the same "
                "one as METRICS_BOOK_FEED_TOKEN",
            ),
            (
                signing_secret(app),
                f"What calls to the operations of the app {app} are signed with",
                "Make one with echo whsec_$(openssl rand -base64 32), and give the "
                "app the same one as METRICS_BOOK_SIGNING_KEY",
            ),
        )
    ]


def _secrets_with(root: Path, app: str) -> str | None:
    """secrets.yml with the names of the app's secrets; None when it has them."""
    path = root / SECRETS
    before = path.read_text(encoding="utf-8") if path.exists() else ""
    listed = parse_yaml(SECRETS, before) or []
    held = {each.get("name") for each in listed if isinstance(each, dict)}
    entries = [each for each in _secret_entries(app) if each["name"] not in held]
    if not entries:
        return None
    head = before.rstrip()
    if not listed:
        head = head.removesuffix("[]")
    if head and not head.endswith("\n"):
        head += "\n"
    after = head + "".join(
        "- "
        + "\n  ".join(f"{key}: {json.dumps(value)}" for key, value in entry.items())
        + "\n"
        for entry in entries
    )
    try:
        kept = parse_yaml(SECRETS, after) == [*listed, *entries]
    except ProjectError:
        kept = False
    if not kept:
        names = " and ".join(str(each["name"]) for each in entries)
        raise refuse(
            codes.APPS_SECRET_MISSING,
            f"{SECRETS} lists its names in a way a new one cannot be added to",
            field=SECRETS,
            value=names,
            suggestion=f"Add {names} with used_by: [jobs] to {SECRETS} yourself, "
            "then run it again.",
        )
    return after


def _compose_with_sending(root: Path) -> str | None:
    """compose.yml with what `jobs` needs to send an action, where mb wrote the file and
    no action of the project sends anything yet. One that somebody changed is left as it
    is: mb check says what is missing there."""
    path = root / COMPOSE
    if not path.is_file() or path.is_symlink() or not (root / "stack.yml").is_file():
        return None
    try:
        if has_connection_actions(root):
            return None
        name = parse_stack((root / "stack.yml").read_text(encoding="utf-8")).name
        syncs, notifications = (root / "syncs.yml").is_file(), has_notifications(root)
    except ProjectError:
        return None
    before, after = (
        project_compose(
            name,
            syncs_enabled=syncs,
            connection_actions_enabled=sends,
            notifications_enabled=notifications,
        )
        for sends in (False, True)
    )
    ours = path.read_text(encoding="utf-8")
    return after if ours == before and after != before else None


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
    for action_path in app.actions:
        action = root / action_path
        if action.exists() or action.is_symlink():
            raise refuse(
                codes.APPS_EXISTS,
                f"{action_path} is there already, and is not written over",
                field="name",
                value=app.name,
                suggestion=f"Move {action_path} away, or give the new app another "
                "name.",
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
    for key, given in (("origin", app.origin), ("owner", app.owner)):
        # A comment sign or a quote would make YAML read another value.
        if given is not None and document[key] != given:
            raise refuse(
                codes.APPS_INVALID,
                f"--{key} goes into {relative} as it is, and reads otherwise there",
                field=f"--{key}",
                value=given,
                suggestion=f"Give --{key} without quotes, # or spaces.",
                exit_code=2,
            )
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
        # The names it asks for, a secret's and its actions', are written with it.
        if each.path == path
        and each.severity == "error"
        and each.code != codes.APPS_SECRET_MISSING
        and not (
            each.code == codes.APPS_UNKNOWN_ACTION and each.value in app.action_names
        )
    ]
    if refusals:
        raise RefusalError(refusals)


def _check_folder(root: Path, folder: Path, name: str) -> None:
    """The app's code has a folder of its own, outside what the project's checks read
    and its image holds: a line of code under apps/ would count as a declaration."""
    project, place = root.resolve(), folder.resolve()
    inside = place.relative_to(project).parts if place.is_relative_to(project) else ()
    if inside and inside[0].casefold() in DIRECTORIES:
        beside = os.path.relpath(project.parent / host_label(name))
        raise refuse(
            codes.APPS_STARTER_FOLDER,
            f"{inside[0]}/ holds the project's own files, which mb check reads. The "
            "app's code goes to a folder of its own, beside the project",
            field="--starter",
            value=str(folder),
            suggestion=f"--starter {beside}",
        )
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


def _move(staged: Path, folder: Path) -> None:
    staged.rename(folder)


def write_app(
    root: Path, app: NewApp, starter: Path | None, *, dry_run: bool
) -> tuple[tuple[str, ...], str]:
    """The files that change, the starter's under `starter` as it was given, and
    their diff. All of them are written, or none."""
    _check(root, app)
    folder = None if starter is None else Path(os.path.abspath(starter))
    if folder is not None:
        _check_folder(root, folder, app.name)
    project = {
        f"{FOLDER}/{app.name}.yml": app.declaration.encode(),
        **{path: text.encode() for path, text in app.actions.items()},
    }
    before = {}
    if (secret := _secrets_with(root, app.name)) is not None:
        project[SECRETS] = secret.encode()
        if (root / SECRETS).exists():
            before[SECRETS] = (root / SECRETS).read_bytes()
    if (compose := _compose_with_sending(root)) is not None:
        project[COMPOSE] = compose.encode()
        before[COMPOSE] = (root / COMPOSE).read_bytes()
    files = dict(project)
    if starter is not None:
        files |= {
            (starter / each).as_posix(): app.starter[each] for each in app.starter
        }
    changed, diff = compare(before, files)
    if dry_run:
        return changed, diff

    def write(base: Path) -> None:
        for name, data in project.items():
            safe_write(base, base / name, data)

    if folder is None:
        atomic_applied(root, write)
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
        # A folder that cannot take its place puts the project's files back too.
        atomic_applied(root, write, check=lambda: _move(staged, folder))
    finally:
        shutil.rmtree(staged, ignore_errors=True)
    return changed, diff
