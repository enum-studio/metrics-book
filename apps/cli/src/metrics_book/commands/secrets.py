"""mb secrets: the names a project's containers need, and the values a person sets.

A value travels between the person and the provider through mb and nowhere else:
what an agent sees is a hint (secrets/hint.py). Every command answers with a
Result, so `--json` carries the same fields as the text.
"""

import functools
import getpass
import json
import os
import re
import shlex
import stat
import subprocess
import sys
import tempfile
from collections.abc import Callable, Sequence
from dataclasses import asdict, replace
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from pathlib import Path
from secrets import token_hex
from typing import Annotated, NoReturn

import typer
import yaml

from metrics_book.commands import JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import Project, ProjectError, load_project
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value
from metrics_book.remote.options import UrlOption
from metrics_book.remote.secrets_display import secrets_text
from metrics_book.secrets import (
    CONTAINERS,
    InfisicalProvider,
    SecretsError,
    SecretsManifest,
    SecretSpec,
    SecretsProvider,
    SopsProvider,
    infisical_provider,
    load_manifest,
    provider_for,
    redact,
)
from metrics_book.secrets.clipboard import (
    CLEAR_AFTER_SECONDS,
    Clipboard,
    NoClipboardError,
    digest_of,
    start_clearer,
    system_clipboard,
)
from metrics_book.secrets.hint import hint
from metrics_book.secrets.keys import CONTAINER_KEY_PATH, default_keys_dir, init_keys
from metrics_book.secrets.manifest import (
    NATIVE_MONITORS,
    PROVIDER_CONTAINERS,
    ManifestNameError,
)
from metrics_book.secrets.providers import (
    check_internal_scope,
    exec_internal_argv,
    require_serving_init,
)
from metrics_book.secrets.provision import (
    HOST_FILE_MODE,
    generated_values,
    missing_generated,
    provision,
    split_refusal,
    split_shared,
)
from metrics_book.secrets.scopes import (
    folder_containers,
    mismatched_native_values,
    misplaced_names,
    unknown_names,
)

app = typer.Typer(
    no_args_is_help=True,
    help="List, show, set, remove, copy, run with and generate secrets "
    "in secrets.yml, and read what a deployment reports of its own. "
    "Project names use SOURCES__*, "
    "DESTINATION__<warehouse>__CREDENTIALS__* or DBT_ENV_SECRET_* with a nonempty "
    "suffix, or DESTINATION__<destination>__API_KEY|TOKEN names a sync in "
    "syncs.yml declares, and jobs as their sole used_by consumer. "
    "Never prints a value.",
)

# Seams for tests: a person at a terminal and a clipboard are what a test lacks.
read_secret: Callable[[str], str] = getpass.getpass
open_clipboard: Callable[[], Clipboard] = system_clipboard
clear_later: Callable[[str], None] = start_clearer

# The most a value read from stdin may be. A key file is a few KiB.
MAX_STDIN_BYTES = 64 * 1024


def stdin_is_terminal() -> bool:
    return sys.stdin.isatty()


ENV_NOTE = (
    "Provider env: this is the environment of this process, not of the containers."
)
NAME_CODES = (codes.SECRETS_UNKNOWN_NAME, codes.SECRETS_CONTAINER)
SET_CODES = (
    *NAME_CODES,
    *(codes.SECRETS_VALUE_ON_COMMAND_LINE, codes.SECRETS_HELD_BY_HOST),
    *(codes.SECRETS_EMPTY, codes.SECRETS_FORMAT, codes.SECRETS_TOO_LARGE),
    codes.SECRETS_NO_CLIPBOARD,
)


def secrets_command(
    name: str, refusal_codes: Sequence[str] = ()
) -> Callable[[Callable[..., None]], Callable[..., None]]:
    """`refusing`, and a SecretsError (a sentence that never holds a value) is the
    refusal `secrets.refused`."""

    def decorate(command: Callable[..., None]) -> Callable[..., None]:
        @functools.wraps(command)
        def converted(*arguments: object, **options: object) -> None:
            try:
                command(*arguments, **options)
            except NoClipboardError as error:
                raise refuse(codes.SECRETS_NO_CLIPBOARD, str(error)) from None
            except ManifestNameError as error:
                raise RefusalError([error.refusal], str(error)) from None
            except SecretsError as error:
                raise refuse(codes.SECRETS_REFUSED, str(error)) from None

        everything = (
            codes.SECRETS_REFUSED,
            codes.PROJECT_UNUSABLE,
            codes.SYNC_ADAPTER_UNREGISTERED,
            *refusal_codes,
        )
        return refusing(name, everything)(converted)

    return decorate


def project_here() -> Project:
    try:
        return load_project()
    except ProjectError as error:
        raise project_unusable(error) from error


def named(manifest: SecretsManifest, name: str) -> SecretSpec:
    # The argument is not repeated back: it may be a value typed in the wrong place.
    secret = manifest.get(name)
    if secret is None:
        raise refuse(
            codes.SECRETS_UNKNOWN_NAME,
            "That name is neither the core's nor in secrets.yml.",
            field="name",
            suggestion="add it to secrets.yml first; mb secrets list shows the names",
            exit_code=2,
        )
    return secret


def hint_of(secret: SecretSpec, value: str) -> str:
    return hint(value, length_only=not secret.show_hint)


def moment(stamp: datetime | None) -> str | None:
    return stamp.isoformat() if stamp else None


def check_container(secret: SecretSpec, container: str | None) -> None:
    """Refuses a container the name is not for, and none where each holds its own."""
    if container is not None and container not in secret.used_by:
        raise refuse(
            codes.SECRETS_CONTAINER,
            f"{secret.name} is for {', '.join(secret.used_by)} only.",
            field="--container",
            exit_code=2,
        )
    if container is None and secret.per_container:
        raise refuse(
            codes.SECRETS_CONTAINER,
            f"{secret.name} takes its own value in each of "
            f"{', '.join(secret.used_by)}.",
            field="--container",
            suggestion="name one with --container",
            exit_code=2,
        )


def holder(secret: SecretSpec, provider: SecretsProvider, container: str | None) -> str:
    """The container whose value a command reads: the one asked for, else the first
    that holds one."""
    check_container(secret, container)
    for candidate in (container,) if container else secret.used_by:
        if secret.name in provider.names(candidate):
            return candidate
    raise refuse(
        codes.SECRETS_NOT_SET,
        f"{secret.name} has no value in any container that uses it.",
        field="name",
        suggestion="mb secrets set <name>",
    )


def finish(
    command: str, result: Result, lines: list[str], *, json_output: bool
) -> NoReturn:
    """Prints the lines on stdout whether or not the command refused: they say what
    was found, and a refusal needs them too."""
    if not json_output and not result.ok:
        for line in lines:
            typer.echo(line)
    emit(command, result, json_output=json_output, text="\n".join(lines), complaint="")


def statuses(
    manifest: SecretsManifest, provider: SecretsProvider
) -> dict[str, list[dict[str, object]]]:
    by_container: dict[str, list[dict[str, object]]] = {}
    # The place of each in catalog/secrets.json, which audit rows name a secret by.
    positions = {
        secret.name: position
        for position, secret in enumerate(manifest.secrets, start=1)
    }
    for container in CONTAINERS:
        held = (
            provider.names(container)
            if container in folder_containers(provider)
            else set()
        )
        by_container[container] = [
            {
                "name": secret.name,
                "position": positions[secret.name],
                "set": secret.name in held,
                "required": secret.required,
                **({"held_by": secret.held_by} if secret.held_by else {}),
            }
            for secret in manifest.for_container(container)
        ]
    return by_container


@app.command()
@secrets_command("secrets init", (codes.USAGE_CONFLICT,))
def init(
    keys_dir: Annotated[
        Path | None,
        typer.Option(
            "--keys-dir",
            help="Where to write the keys. "
            "Default: ~/.config/metrics-book/age/<name in stack.yml>.",
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Make the age keys, sops rules and container files the sops provider needs.

    Makes only what is missing, so running it again adds a new container's key
    and file and leaves the rest as they were. Entrypoint files are encrypted
    to their own key and yours. Native monitor and restore files use your host
    key only; these services receive no key or provider identity. Files hold no
    value until mb secrets set gives them one.
    Postgres receives no provider provisioning. Init prints each key's host
    variable, such as JOBS_AGE_KEY_FILE, which compose.yml mounts read-only.

    Under infisical it makes nothing, and says the one-time steps in Infisical
    and on the VM instead.

    Example: mb secrets init --json
    """
    project = project_here()
    provider = project.stack.secrets_provider
    if provider == "infisical":
        if keys_dir is not None:
            raise refuse(
                codes.USAGE_CONFLICT,
                "--keys-dir is for sops; the infisical provider keeps no keys.",
                field="--keys-dir",
                exit_code=2,
            )
        steps = infisical_steps(infisical_provider(project))
        folders = {container: f"/{container}" for container in PROVIDER_CONTAINERS}
        details: dict[str, object] = {
            "provider": provider,
            "folders": folders,
            "steps": steps,
        }
        text = "\n".join(f"{n}. {step}" for n, step in enumerate(steps, start=1))
        emit(
            "secrets init", Result(details=details), json_output=json_output, text=text
        )
    if provider != "sops":
        raise refuse(
            codes.USAGE_CONFLICT,
            f"mb secrets init sets up sops; this project's provider is {provider}.",
            field="secrets.provider",
            exit_code=2,
        )
    directory = keys_dir or default_keys_dir(project.stack.name)
    initialized = init_keys(project, directory)
    lines: list[str] = []
    for heading, paths in (
        ("Created, keys mode 0400:", initialized.created),
        ("Added the missing containers' rules to:", initialized.updated),
        ("Left as they were:", initialized.kept),
    ):
        lines += [heading] if paths else []
        for path in paths:
            inside = path.is_relative_to(project.root)
            lines.append(f"  {path.relative_to(project.root) if inside else path}")
    lines.append("Copy each container's key to the VM, mode 0400:")
    lines += [
        f"  {key.file}  ->  {key.vm_path}"
        for key in initialized.keys
        if key.vm_path is not None
    ]
    lines.append(
        "Set these in the host env file; compose mounts each key read-only "
        f"at {CONTAINER_KEY_PATH} in its own container:"
    )
    lines += [
        f"  {key.compose_variable}={key.vm_path}"
        for key in initialized.keys
        if key.compose_variable is not None
    ]
    lines.append(
        "Native monitors and restore use operator.key on the trusted launch host; "
        "never mount it into any service."
    )
    lines.append("operator.key stays with the host operator, outside containers.")
    lines.append(
        "Postgres needs host environment POSTGRES_EXPORTER_PASSWORD at first start; "
        "mb dev supplies a synthetic value."
    )
    if keys_dir is not None:
        operator = next(key for key in initialized.keys if key.vm_path is None)
        lines.append(f"For mb secrets set, export SOPS_AGE_KEY_FILE={operator.file}")
    listed = [
        {
            **asdict(key),
            "file": str(key.file),
            "vm_path": key.vm_path,
            "compose_variable": key.compose_variable,
        }
        for key in initialized.keys
    ]
    result = Result(
        changed=tuple(
            str(path) for path in (*initialized.created, *initialized.updated)
        ),
        details={
            "keys_dir": str(directory),
            "keys": listed,
            "files": [str(path) for path in initialized.files],
            "created": [str(path) for path in initialized.created],
            "updated": [str(path) for path in initialized.updated],
            "kept": [str(path) for path in initialized.kept],
        },
    )
    emit("secrets init", result, json_output=json_output, text="\n".join(lines))


def infisical_steps(provider: InfisicalProvider) -> list[str]:
    """What a person does once in Infisical and on the VM; mb can do none of it."""
    provider.check_domain()
    folders = ", ".join(f"/{container}" for container in PROVIDER_CONTAINERS)
    return [
        f"In Infisical at {provider.domain}, project {provider.project_id}, "
        f"environment {provider.environment}: make a folder per container, "
        f"{folders}. Writing to a folder of a production environment is as "
        "powerful as merging to main: put an approval policy on the environment. "
        "Only declared names may reach their reviewed consumer.",
        "Make a machine identity per entrypoint container, with universal auth, "
        "that reads "
        "its own folder and no other, in the selected environment only. "
        "Do not reuse an identity across environments. "
        "Set its access token's TTL to a few "
        "minutes, since authentication is needed only at start, and its Trusted "
        "IPs to the VM's address.",
        "api and jobs: on the VM, write the container's own identity to a file, "
        "the client id and then the client secret, one a line, mode 0400 and "
        "owned by the container's user, and set API_INFISICAL_IDENTITY_FILE and "
        "JOBS_INFISICAL_IDENTITY_FILE to the two paths. compose mounts each "
        "read-only at /run/secrets/infisical_identity, and the entrypoint reads "
        "it for its login call alone. The project, environment and server are "
        "baked into the images from stack.yml by mb build.",
        "serve_init and anfra have no route out, so their entrypoint fetches "
        "nothing. On the VM, keep each one's client id and secret where only what "
        "starts that container reads them. As that identity, use mb secrets start "
        "--container <container>; it refuses undeclared folder names before Compose.",
        "For every mb Infisical command and build, set MB_INFISICAL_DOMAIN as a "
        "literal in reviewed "
        "host configuration outside the project. Never derive it from the checkout.",
        "Email alerts: set MB_ALERT_SMARTHOST as a reviewed literal outside the "
        "project, matching alert_email_smarthost. Never derive it from the checkout.",
        "Native monitors and restore: make one launch identity per container, "
        "with access to its own folder in the selected environment only. "
        "Keep each identity on the launch host, never mount it into services. "
        "Use mb secrets start --container <container> for each service; "
        "each launch checks and injects one authenticated folder snapshot. "
        "Postgres needs no provider identity.",
        "mb secrets set, list and check run infisical as you: infisical login "
        "first. Signed in as a person, the CLI keeps an encrypted backup of each "
        "folder it reads in ~/.infisical/secrets-backup; as a machine identity, "
        "none.",
    ]


def format_rule(secret: SecretSpec) -> Callable[[str], str | None]:
    """The sentence a value breaks, or None; it never holds the value."""
    if not secret.format:
        return lambda value: None
    pattern = re.compile(secret.format)

    def check(value: str) -> str | None:
        if pattern.fullmatch(value):
            return None
        return (
            f"The value does not match the format secrets.yml gives {secret.name}: "
            f"{secret.format}"
        )

    return check


def take_from_stdin(name: str) -> str:
    """What stdin holds without its trailing line break, as gh secret set reads it.

    The limit applies to the value after the break is trimmed. It reads the limit
    plus room for a final `\r\n` and one byte; if that filled the buffer it reads
    one more, and input still left is refused, never cut short. A stream that never
    ends cannot fill memory.
    """
    stream = sys.stdin.buffer
    body = stream.read(MAX_STDIN_BYTES + 3)
    if len(body) == MAX_STDIN_BYTES + 3:
        body += stream.read(1)
    trimmed = body.rstrip(b"\r\n")
    more_input = len(body) > MAX_STDIN_BYTES + 3
    if len(trimmed) > MAX_STDIN_BYTES or more_input:
        size = len(trimmed)
        if more_input and size > MAX_STDIN_BYTES:
            how = f"may be at most {MAX_STDIN_BYTES:,} bytes; reading stopped at {size}"
        elif more_input:
            how = (
                f"is {size} bytes, within the {MAX_STDIN_BYTES:,} limit, "
                "and more input followed"
            )
        else:
            how = f"is {size} bytes; at most {MAX_STDIN_BYTES:,}"
        raise refuse(
            codes.SECRETS_TOO_LARGE,
            f"The value on stdin {how}, so nothing was written.",
            field="value",
            value=size,
            suggestion="a secret is a token or a key file; pipe only that, as in "
            f"mb secrets set {name} < key.json",
        )
    try:
        return trimmed.decode()
    except UnicodeDecodeError:
        raise refuse(
            codes.SECRETS_FORMAT,
            "The value on stdin is not UTF-8 text, so nothing was written.",
            field="value",
            suggestion="pipe the text of the secret, not a binary file",
        ) from None


@app.command(
    "set",
    context_settings={"allow_extra_args": True, "ignore_unknown_options": True},
)
@secrets_command("secrets set", SET_CODES)
def set_secret(
    context: typer.Context,
    name: Annotated[str, typer.Argument(help="The secret's name, as listed.")],
    container: Annotated[
        str | None,
        typer.Option(
            "--container",
            help="Set it for this container only. Default: every one that uses it.",
        ),
    ] = None,
    from_clipboard: Annotated[
        bool,
        typer.Option(
            "--from-clipboard", help="Take the value from the clipboard and clear it."
        ),
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Take a secret's value from a person and write it through the provider.

    Reads the value as gh secret set does. With a terminal: a prompt without echo.
    Without one: stdin to its end, at most 64 KiB, minus trailing line breaks, so
    `gh auth token | mb secrets set NAME` and `mb secrets set NAME < key.json` both
    work. With --from-clipboard: the clipboard, which is cleared. Pipe the value
    from the command that makes it; never echo a value into set. A value on the
    command line is refused, so it never lands in shell history. The result holds
    the new hint, never a value. To compare a rotation with the old value, run
    mb secrets show first and note the hint. The agent
    settings ask the person before this runs, and the person sees the whole command.

    Example: op read op://vault/token | mb secrets set SOURCES__SHOPIFY__ACCESS_TOKEN
    """
    if context.args:
        raise refuse(
            codes.SECRETS_VALUE_ON_COMMAND_LINE,
            "mb secrets set takes no value on the command line, where shell "
            "history keeps it.",
            suggestion="pipe the value from the command that makes it into mb secrets "
            "set <name>, or use --from-clipboard",
            exit_code=2,
        )
    project = project_here()
    secret = named(load_manifest(project.root), name)
    if secret.held_by:
        raise refuse(
            codes.SECRETS_HELD_BY_HOST,
            f"{name} is held by the {secret.held_by}, outside provider folders. "
            "The host supplies it through its reviewed container startup mapping.",
            field="name",
            suggestion=(
                "supply POSTGRES_EXPORTER_PASSWORD in the host environment "
                "at first start; "
                "mb dev supplies a synthetic value"
                if name == "POSTGRES_EXPORTER_PASSWORD"
                else "mb secrets init says where the host keeps it"
            ),
            exit_code=2,
        )
    if not secret.applies_to(project.stack):
        raise refuse(
            codes.SECRETS_REFUSED,
            "This name is not active in the built image.",
            field="name",
            suggestion="Choose an active name in mb secrets list, or change the "
            "warehouse or search provider in stack.yml and rebuild first.",
        )
    secret = replace(secret, used_by=secret.containers(project.stack))
    check_container(secret, container)
    if project.stack.secrets_provider == "env":
        raise refuse(
            codes.SECRETS_REFUSED,
            "This project's provider is env, which stores nothing.",
            field="secrets.provider",
            suggestion=f"set {name} in whatever starts the containers",
            exit_code=2,
        )
    provider = provider_for(project)
    targets = (container,) if container is not None else secret.used_by
    if isinstance(provider, SopsProvider):
        for target in targets:
            provider.prepare_write(target)
    check = format_rule(secret)
    board: Clipboard | None = None
    if from_clipboard:
        board = open_clipboard()
        try:
            value = board.read().strip("\r\n")
        finally:
            # Cleared as soon as it is read: refused or not, it should not stay.
            board.clear()
    elif stdin_is_terminal():
        value = read_secret(f"Value for {name} (not shown): ")
    else:
        value = take_from_stdin(name)
    if not value:
        raise refuse(
            codes.SECRETS_EMPTY,
            "Nothing was entered, so nothing was written.",
            field="value",
            suggestion="pipe the value from the command that makes it, use "
            f"--from-clipboard, or ask the person to run mb secrets set {name} in "
            "their own terminal",
            exit_code=2,
        )
    problem = check(value)
    if problem is not None:
        raise refuse(
            codes.SECRETS_FORMAT,
            problem,
            field=name,
            value=len(value),
            suggestion=secret.how_to_get or "check the value with whoever issued it",
        )
    for target in targets:
        provider.set(target, name, value)
    now = hint_of(secret, value)
    emit(
        "secrets set",
        Result(
            changed=tuple(f"{target}/{name}" for target in targets),
            details={
                "name": name,
                "containers": list(targets),
                "hint": now,
            },
        ),
        json_output=json_output,
        text=f"Set {name} for {', '.join(targets)}. Now: {now}.",
    )


@app.command("list")
@secrets_command("secrets list")
def list_secrets(json_output: JsonOption = False) -> None:
    """Show every name stack.yml needs, the core's and secrets.yml's, per container.

    Says whether each is set or missing. Never a value. --json adds each secret's
    position: an audit row of the Secrets section names a secret by its position at
    the row's commit, so run this at that commit to tell which one it was.

    Example: mb secrets list --json
    """
    project = project_here()
    provider_name = project.stack.secrets_provider
    manifest = load_manifest(project.root).applying_to(project.stack)
    listed = statuses(manifest, provider_for(project))
    lines = [ENV_NOTE if provider_name == "env" else f"Provider {provider_name}."]
    width = max(
        (len(str(entry["name"])) for entries in listed.values() for entry in entries),
        default=0,
    )
    for container, entries in listed.items():
        lines.append(container)
        for entry in entries:
            state = "set" if entry["set"] else "missing"
            if entry.get("held_by"):
                state = "on the VM"
            elif entry["required"] and not entry["set"]:
                state += ", required"
            lines.append(f"  {entry['name']!s:<{width}}  {state}")
    details: dict[str, object] = {"provider": provider_name, "containers": listed}
    emit(
        "secrets list",
        Result(details=details),
        json_output=json_output,
        text="\n".join(lines),
    )


@app.command()
@refusing(
    "secrets status",
    (
        *codes.REMOTE_CODES,
        codes.SECRETS_SCOPE_REQUIRED,
        codes.ACCESS_PERSON_REQUIRED,
    ),
)
def status(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Show what a deployment's containers report of their own secrets, by area.

    The names, states, dates and uses the signed-in person may list on the Secrets
    page in Settings. Needs no project. Never a value and never a hint: hints are
    on that page, and from mb secrets show for whoever holds the provider's
    credential.

    Requires mb login --scopes secrets:read --url ORIGIN, which a person approves
    in the browser. It lasts at most one hour and is not refreshed. The data login
    and an access:write grant do not include it.

    Exits 0 whatever the states are, missing secrets included, and 1 only when
    refused. A report can be forged by a process that holds the jobs database
    login, so show this to a person and let no job, alert or script act on it.
    mb secrets check is the command that fails on a missing secret.

    Example: mb secrets status --url https://metrics.example.com --json
    """
    result = execute_read("list_secrets", url=url)
    emit(
        "secrets status",
        result,
        json_output=json_output,
        text=""
        if json_output
        else secrets_text(json_value(result.details["data"]), datetime.now(UTC)),
    )


@app.command()
@secrets_command("secrets show", NAME_CODES)
def show(
    name: Annotated[str, typer.Argument(help="The secret's name, as listed.")],
    json_output: JsonOption = False,
) -> None:
    """Show a secret: its description, containers, hint, set date and rotation due date.

    The hint says which value is set (a prefix, the last 4 characters and the
    length) and is never enough to use it. Under the env provider only the names
    this process has are shown.

    Example: mb secrets show SOURCES__SHOPIFY__ACCESS_TOKEN --json
    """
    project = project_here()
    secret = named(load_manifest(project.root), name)
    provider = provider_for(project)
    rows: list[dict[str, object]] = []
    lines = [f"{secret.name}: {secret.description}"]
    for container in secret.used_by:
        if secret.held_by:
            rows.append({"container": container, "held_by": secret.held_by})
            lines.append(f"  {container}: on the {secret.held_by}")
            continue
        if secret.name not in provider.names(container):
            rows.append({"container": container, "set": False})
            lines.append(f"  {container}: missing")
            continue
        value = provider.reveal(container, name)
        stamp = provider.set_at(container, name)
        due = stamp + timedelta(days=secret.rotate_days) if stamp else None
        rows.append(
            {
                "container": container,
                "set": True,
                "hint": hint_of(secret, value),
                "set_at": moment(stamp),
                "due": moment(due),
            }
        )
        when = f", set {stamp:%Y-%m-%d}, due {due:%Y-%m-%d}" if stamp and due else ""
        lines.append(f"  {container}: {hint_of(secret, value)}{when}")
    details: dict[str, object] = {
        "name": secret.name,
        "description": secret.description,
        "how_to_get": secret.how_to_get or None,
        "rotate_days": secret.rotate_days,
        "provider": project.stack.secrets_provider,
        "containers": rows,
    }
    if all(row.get("set_at") is None for row in rows if row.get("set")):
        provider_name = project.stack.secrets_provider
        why = (
            "no commit has changed this secrets file yet"
            if provider_name == "sops"
            else f"mb reads no set date from the {provider_name} provider"
        )
        details["set_dates"] = why
        lines.append(f"No set date: {why}.")
    emit(
        "secrets show",
        Result(details=details),
        json_output=json_output,
        text="\n".join(lines),
    )


@app.command()
@secrets_command(
    "secrets copy", (*NAME_CODES, codes.SECRETS_NOT_SET, codes.SECRETS_CORE_NAME)
)
def copy(
    name: Annotated[str, typer.Argument(help="The secret's name, as listed.")],
    container: Annotated[
        str | None,
        typer.Option("--container", help="Copy this container's value."),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Put a secret's value on the clipboard for the person to paste elsewhere.

    The value is marked concealed where the system allows it, and the clipboard
    clears itself after 45 seconds if it still holds the value. Never read the
    clipboard yourself. Refused where there is no clipboard, such as over ssh, and
    for a core name unless a person runs it at a terminal.
    The agent settings ask the person before this runs: that approval is the control.

    Example: mb secrets copy SOURCES__SHOPIFY__ACCESS_TOKEN --json
    """
    project = project_here()
    secret = named(load_manifest(project.root), name)
    if secret.core and not stdin_is_terminal():
        # A person at a terminal can; an agent's command has none, and a core name
        # can write to production.
        raise refuse(
            codes.SECRETS_CORE_NAME,
            "The core's secrets can write to production, and no agent holds one.",
            field="name",
            suggestion="a person runs mb secrets copy in a terminal",
        )
    provider = provider_for(project)
    source = holder(secret, provider, container)
    value = provider.reveal(source, name)
    board = open_clipboard()
    board.write(value)
    try:
        clear_later(digest_of(value))
    except SecretsError:
        board.clear()
        raise
    shown = hint_of(secret, value)
    emit(
        "secrets copy",
        Result(
            details={
                "name": name,
                "container": source,
                "hint": shown,
                "clears_after_seconds": CLEAR_AFTER_SECONDS,
            }
        ),
        json_output=json_output,
        text=f"Copied {name} ({shown}). The clipboard clears in "
        f"{CLEAR_AFTER_SECONDS} seconds if it still holds it.",
    )


@app.command(
    "run",
    context_settings={"ignore_unknown_options": True},
)
@secrets_command(
    "secrets run",
    (*NAME_CODES, codes.SECRETS_CORE_NAME, codes.SECRETS_RUN_FAILED),
)
def run_with(
    command: Annotated[list[str], typer.Argument(help="The command, after --.")],
    only: Annotated[
        str,
        typer.Option(
            "--only", help="The names from secrets.yml to give it, comma separated."
        ),
    ],
    json_output: JsonOption = False,
) -> None:
    """Run one command with the named secrets in its environment and no others.

    The person who approves each run is the control: the agent settings ask before
    `mb secrets run`, because the command can be anything and runs with the
    person's files readable. Only names from the project's secrets.yml are
    allowed, and its output and errors have every value redacted, which catch a
    slip, not an attack: a command that transforms a value, or reads the core's
    from a file, gets past them. It runs with an empty temporary HOME.

    The command's exit code is mb's exit code, as with env and uv run; --json
    carries it as exit_code with an empty refusals list. mb's own refusals, made
    before the command starts, exit 1 or 2 and fill refusals.

    Example: mb secrets run --only SOURCES__SHOPIFY__ACCESS_TOKEN -- curl -s https://shop.example/admin
    """
    names = [part.strip() for part in only.split(",") if part.strip()]
    if not names:
        raise refuse(
            codes.USAGE_CONFLICT,
            "--only names no secret.",
            field="--only",
            exit_code=2,
        )
    project = project_here()
    manifest = load_manifest(project.root)
    provider = provider_for(project)
    chosen = [named(manifest, each) for each in names]
    # Every refusal that needs no value comes before any value is read.
    if any(secret.core or secret.held_by for secret in chosen):
        raise refuse(
            codes.SECRETS_CORE_NAME,
            "The core's secrets can write to production, and no agent holds one.",
            field="--only",
            suggestion="name a secret from the project's own secrets.yml",
        )
    values = {
        secret.name: provider.reveal(holder(secret, provider, None), secret.name)
        for secret in chosen
    }
    try:
        with tempfile.TemporaryDirectory(prefix="mb-run-home-") as home:
            # An empty HOME: the command finds none of the user's dotfiles, such as
            # an age key under ~/.config or an Infisical session under ~/.infisical.
            environment = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": home,
                "LANG": os.environ.get("LANG", "C.UTF-8"),
                **values,
            }
            done = subprocess.run(
                command,
                env=environment,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                check=False,
            )
    except OSError:
        raise refuse(
            codes.SECRETS_RUN_FAILED,
            "The command could not be started.",
            field="command",
            suggestion="check that it is installed and on PATH",
        ) from None
    output = [
        redact(stream.decode(errors="replace"), values.values())
        for stream in (done.stdout, done.stderr)
    ]
    if not json_output:
        typer.echo(output[0], nl=False)
        typer.echo(output[1], nl=False, err=True)
    result = Result(
        details={
            "names": names,
            "exit_code": done.returncode,
            "stdout": output[0],
            "stderr": output[1],
        }
    )
    if json_output:
        typer.echo(json.dumps(result.document("secrets run"), indent=2))
    # A signal (negative) is reported as a shell does.
    raise typer.Exit(
        code=done.returncode if done.returncode >= 0 else 128 - done.returncode
    )


@app.command()
@secrets_command(
    "secrets generate",
    (
        *NAME_CODES,
        *(codes.USAGE_CONFLICT, codes.SECRETS_NOT_GENERATED),
        codes.SECRETS_ALREADY_SET,
        codes.SECRETS_SHARED_SPLIT,
    ),
)
def generate(
    name: Annotated[
        str | None, typer.Argument(help="A name marked generate in the manifest.")
    ] = None,
    missing: Annotated[
        bool, typer.Option("--missing", help="Every generate name that is not set.")
    ] = False,
    rotate: Annotated[
        bool, typer.Option("--rotate", help="Replace a value that is already set.")
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Make a random value for a name marked `generate` and write it.

    The value is the manifest's number of random bytes from Python's secrets
    module, written as hexadecimal, so setting up a new project needs no person for
    those names. A name that is already set needs --rotate; the result then repeats
    what its description says rotating does.
    The agent settings ask the person before this runs: that approval is the control.

    Example: mb secrets generate --missing --json
    """
    if (name is None) == (not missing) or (missing and rotate):
        raise refuse(
            codes.USAGE_CONFLICT,
            "Give one name, or --missing; --rotate goes with a name.",
            field="name",
            exit_code=2,
        )
    project = project_here()
    whole = load_manifest(project.root)
    provider = provider_for(project)
    if isinstance(provider, SopsProvider):
        for target in PROVIDER_CONTAINERS:
            provider.prepare_write(target)
    if name is not None:
        secret = named(whole, name)
        if not secret.generate:
            raise refuse(
                codes.SECRETS_NOT_GENERATED,
                f"{name} is not marked generate in the manifest.",
                field="name",
                suggestion="mark it generate: 32 in secrets.yml, or run mb secrets set",
            )
        chosen = [(secret, secret.used_by)]
        split = []
    else:
        # --missing leaves a container that already has a value as it is.
        applied = whole.applying_to(project.stack)
        chosen = missing_generated(applied, provider)
        split = split_shared(applied, provider)
    made: list[dict[str, object]] = []
    for secret, targets in chosen:
        held = [c for c in secret.used_by if secret.name in provider.names(c)]
        if held and not rotate and name is not None:
            raise refuse(
                codes.SECRETS_ALREADY_SET,
                f"{secret.name} is already set. {secret.description}",
                field="name",
                suggestion="--rotate replaces it",
            )
        values = generated_values(secret, targets, token_hex)
        for container, value in values.items():
            provider.set(container, secret.name, value)
        made.append(
            {
                "name": secret.name,
                "containers": list(targets),
                "hint": hint_of(secret, values[targets[0]]),
                **({"rotating": secret.description} if held else {}),
            }
        )
    if name is None and split:
        raise split_refusal(split, [str(each["name"]) for each in made])
    lines = [f"Generated {each['name']}: {each['hint']}." for each in made]
    emit(
        "secrets generate",
        Result(
            changed=tuple(str(each["name"]) for each in made),
            details={"generated": made},
        ),
        json_output=json_output,
        text="\n".join(lines or ["Nothing to generate."]),
    )


@app.command("provision")
@secrets_command(
    "secrets provision",
    (
        codes.USAGE,
        codes.USAGE_CONFLICT,
        codes.FILESYSTEM,
        codes.SECRETS_FORMAT,
        codes.SECRETS_PROVISION_UNSUPPORTED,
        codes.SECRETS_DATABASE_ALLOWED_HOSTS,
        codes.SECRETS_PROVISION_PATH_INSIDE,
        codes.SECRETS_PROVISION_PATH_IN_GIT,
        codes.SECRETS_BACKUP_PAIR_INCOMPLETE,
        codes.SECRETS_BACKUP_KEYGEN_REQUIRED,
        codes.SECRETS_BACKUP_PAIR_MISMATCH,
        codes.SECRETS_SHARED_SPLIT,
    ),
)
def provision_passwords(
    host_env: Annotated[
        Path,
        typer.Option(
            "--host-env",
            help="The file outside the project that holds each Postgres role "
            "password as NAME=value, mode 0600. Compose reads it at first start.",
        ),
    ],
    compose_override: Annotated[
        Path | None,
        typer.Option(
            "--compose-override",
            help="Required for env or --enable-delivery: the file outside the "
            "project that maps host names to service environments. Names only.",
        ),
    ] = None,
    postgres_host: Annotated[
        str,
        typer.Option("--postgres-host", help="The live Postgres server's host name."),
    ] = "postgres",
    enable_delivery: Annotated[
        bool,
        typer.Option(
            "--enable-delivery",
            help="Prepare the reviewed project's isolated delivery roles and URLs. "
            "Requires --compose-override; a person activates the roles separately.",
        ),
    ] = False,
    dry_run: Annotated[
        bool,
        typer.Option(
            "--dry-run", help="List the names, paths and mode; write nothing."
        ),
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Provision database logins and the env provider's backup identity.

    A person runs this once, before the stack's first start. An agent runs it only
    on a throwaway folder, never against a deployment. A password already in the
    host file is kept, since Postgres made its role with it, so a re-run adds only
    what is missing. Both files must lie outside the project.

    Provider sops: each container's login is set in its own encrypted file, and
    every name marked generate is made as mb secrets generate --missing makes it.
    A login the provider already holds is kept, so a re-run never replaces a live
    one; a person replaces one with mb secrets set.
    Provider env: the logins and generated names go in the host file too, under
    service-qualified names such as API_DATABASE_URL, and --compose-override maps
    them. A missing backup age pair is generated with age-keygen: the identity
    reaches restore alone and its public recipient reaches jobs. A complete pair
    is kept; an incomplete pair is refused without writes. Provider infisical is
    refused: set each name there.

    No value is printed. So, unlike other commands, --dry-run shows no diff: a
    diff of these files would be the passwords.

    --enable-delivery prepares only the roles the reviewed project uses, without
    contacting Postgres. Connection actions and notifications need only the
    grant consumer. Syncs also need the result writer, and Postgres syncs the
    export reader. Recreate Postgres with the generated override, then a person
    runs its /docker-entrypoint-initdb.d/activate_sender script explicitly.

    Example: mb secrets provision --host-env /etc/metrics-book/shop.env --dry-run --json
    """
    project = project_here()
    outcome = provision(
        project,
        provider_for(project),
        host_env,
        compose_override,
        postgres_host,
        dry_run=dry_run,
        enable_delivery=enable_delivery,
    )
    pairs = {
        "provider_set": outcome.provider_set,
        "provider_kept": outcome.provider_kept,
        "skipped": outcome.skipped,
    }
    mode = outcome.host_env_mode
    before = "a new file" if mode is None else f"mode {mode:04o}"
    next_step = None
    if not dry_run and "BACKUP_AGE_IDENTITY" in outcome.generated:
        next_step = (
            f"Copy BACKUP_AGE_IDENTITY from {host_env} to your offline recovery store; "
            "without it, offsite backups cannot be decrypted."
        )
    activation_command = None
    if outcome.delivery_roles:
        activation_command = shlex.join(
            [
                "docker",
                "compose",
                "--env-file",
                str(host_env),
                "-f",
                "compose.yml",
                "-f",
                str(compose_override),
                "exec",
                "--user",
                "postgres",
                "postgres",
                "bash",
                "/docker-entrypoint-initdb.d/activate_sender",
            ]
        )
        delivery_step = (
            "A person must recreate Postgres with this host file and override, "
            "then run its activate_sender operator script before starting jobs. "
            "No database role has been changed by this command."
        )
        next_step = f"{next_step} {delivery_step}" if next_step else delivery_step
    text = (
        f"{'Would write' if dry_run else 'Wrote'} {host_env}, {before} to "
        f"{HOST_FILE_MODE:04o}: {len(outcome.generated)} new names, "
        f"{len(outcome.kept)} kept. Compose override: {compose_override or 'none'}.\n"
        f"Provider: {len(outcome.provider_set)} set, {len(outcome.provider_kept)} "
        f"kept; {len(outcome.skipped)} logins skipped. --json lists each name."
        + (f"\nNext step: {next_step}" if next_step else "")
    )
    emit(
        "secrets provision",
        Result(
            changed=outcome.changed,
            details={
                "dry_run": dry_run,
                "host_env": str(host_env),
                "host_env_mode": None if mode is None else f"{mode:04o}",
                "host_env_mode_written": f"{HOST_FILE_MODE:04o}",
                "compose_override": str(compose_override) if compose_override else None,
                "generated": list(outcome.generated),
                "next_step": next_step,
                "delivery_roles": list(outcome.delivery_roles),
                "activation_command": activation_command,
                "kept": list(outcome.kept),
                **{
                    key: [{"container": c, "name": name} for c, name in each]
                    for key, each in pairs.items()
                },
            },
        ),
        json_output=json_output,
        text=text,
    )


COMPOSE_ENVIRONMENT = frozenset(
    {
        "PATH",
        "HOME",
        "DOCKER_HOST",
        "DOCKER_CONTEXT",
        "DOCKER_CONFIG",
        "DOCKER_TLS_VERIFY",
        "DOCKER_CERT_PATH",
        "MB_ANFRA_IMAGE",
        "MB_JOBS_IMAGE",
        "LOG_LEVEL",
    }
)


def check_compose_project(project: Project, retry: str) -> None:
    selected_project = os.environ.get("COMPOSE_PROJECT_NAME")
    if selected_project and selected_project != project.stack.name:
        raise refuse(
            codes.SECRETS_REFUSED,
            "COMPOSE_PROJECT_NAME must match stack.yml.",
            field="COMPOSE_PROJECT_NAME",
            value=len(selected_project),
            suggestion="Set COMPOSE_PROJECT_NAME to stack.yml's name, "
            f"then retry {retry}.",
        )


SERVICE_ENVIRONMENT = {
    "restore": frozenset(
        {
            "BACKUP_PATH",
            "BACKUP_URI",
            "RESTORE_DISK_FLOOR_BYTES",
            "RESTORE_DATA_CEILING_BYTES",
            "RESTORE_TIMEOUT_SECONDS",
        }
    ),
    "alertmanager": frozenset({"ALERT_RECEIVER"}),
}


class InternalContainer(StrEnum):
    anfra = "anfra"
    serve_init = "serve_init"
    victoriametrics = "victoriametrics"
    vmalert = "vmalert"
    gatus = "gatus"
    postgres_exporter = "postgres_exporter"
    alertmanager = "alertmanager"
    restore = "restore"


@app.command()
@secrets_command("secrets start")
def start(
    container: Annotated[
        InternalContainer,
        typer.Option(help="Internal service, native monitor or restore."),
    ],
    dry_run: Annotated[
        bool, typer.Option(help="Preview without provider or Docker calls.")
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Start one container after checking its provider folder names.

    Operator only, Infisical only. Supply its machine identity on the host.
    Set MB_INFISICAL_DOMAIN as a literal in reviewed host configuration outside
    the project. Never derive it from the checkout; a missing value or mismatch
    with stack.yml refuses before authentication.
    Email alerts also require MB_ALERT_SMARTHOST as an independent host literal
    matching alert_email_smarthost. Never derive it from the checkout.
    serve_init runs to completion; anfra requires its successful exit on the
    selected jobs image. Uses a core-owned model with explicit mappings.

    Example: mb secrets start --container serve_init --dry-run --json
    """
    project = project_here()
    retry = f"mb secrets start --container {container}"
    check_compose_project(project, retry + (" --dry-run" if dry_run else ""))
    provider = provider_for(project)
    if not isinstance(provider, InfisicalProvider):
        raise refuse(
            codes.SECRETS_REFUSED,
            "The host launcher requires the Infisical provider.",
            field="secrets.provider",
            value=project.stack.secrets_provider,
            suggestion="Select Infisical in stack.yml, then retry mb secrets start.",
        )
    if not dry_run:
        provider.check_domain()
    environment = {
        n: v
        for n, v in os.environ.items()
        if n in COMPOSE_ENVIRONMENT | SERVICE_ENVIRONMENT.get(container, frozenset())
    }
    with tempfile.TemporaryDirectory(prefix="mb-internal-") as directory:
        manifest = load_manifest(project.root)
        try:
            argv = exec_internal_argv(
                manifest,
                project,
                container,
                {},
                Path(directory) / "internal.yml",
                environment=None if dry_run else environment,
            )
        except ProjectError as error:
            raise project_unusable(error) from None
        receiver = project.stack.monitoring.get("alert_receiver", "") or "webhook"
        selected_receiver = os.environ.get("ALERT_RECEIVER") or receiver
        if container == "alertmanager" and selected_receiver != receiver:
            raise refuse(
                codes.SECRETS_REFUSED,
                "ALERT_RECEIVER must match stack.yml.",
                field="ALERT_RECEIVER",
                value=len(selected_receiver),
                suggestion="Match stack.yml's receiver and run mb fmt, "
                "then retry mb secrets start.",
            )
        if container == "restore" and not dry_run and not os.environ.get("BACKUP_PATH"):
            raise refuse(
                codes.SECRETS_REFUSED,
                "Restore needs the operator's backup path.",
                field="BACKUP_PATH",
                value="missing",
                suggestion="Set BACKUP_PATH to the external backup store, "
                "then retry mb secrets start.",
            )
        folder = {} if dry_run else provider.launch_folder(container)
        check_internal_scope(manifest, container, folder)
        missing = [
            s.name
            for s in manifest.applying_to(project.stack).for_container(container)
            if s.required and not s.held_by and not folder.get(s.name, "").strip()
        ]
        if not dry_run and missing:
            raise refuse(
                codes.SECRETS_REFUSED,
                "Required names are missing or empty: " + ", ".join(missing),
                field=f"{container}.missing",
                value=len(missing),
                suggestion="Set the required names, then run mb secrets check.",
            )
        if not dry_run:
            if container == "anfra":
                require_serving_init(argv, environment)
            try:
                completed = subprocess.run(
                    argv,
                    env=environment | folder,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    check=False,
                    timeout=300,
                )
            except (OSError, subprocess.TimeoutExpired):
                raise refuse(
                    codes.SECRETS_REFUSED,
                    "The reviewed host launcher could not finish.",
                    field="launcher.state",
                    value="unfinished",
                    suggestion="Check Docker, then retry mb secrets start.",
                ) from None
            if completed.returncode:
                # Provider and Compose diagnostics can contain values.
                raise refuse(
                    codes.SECRETS_REFUSED,
                    "The reviewed host launch must succeed.",
                    field="launcher.exit_code",
                    value=completed.returncode,
                    suggestion="Check the operator's provider and Docker setup.",
                )
            if container in NATIVE_MONITORS and container != "postgres_exporter":
                from metrics_book.secrets.runtime import retire

                document = yaml.safe_load(
                    (Path(directory) / "internal.yml").read_text()
                )
                try:
                    retire(
                        document["volumes"]["monitoring_runtime"]["name"], environment
                    )
                except RefusalError as error:
                    error.changed = (container,)
                    raise
    emit(
        "secrets start",
        Result(
            changed=() if dry_run else (container,),
            details={
                "dry_run": dry_run,
                "container": container,
                "project_name": project.stack.name,
            },
        ),
        json_output=json_output,
        text=f"{'Previewed' if dry_run else 'Started'} {container}.",
    )


def stored_state(path: Path, container: str) -> tuple[bytes, int] | None:
    """The ciphertext and mode of a stored file, None when it does not exist.

    Replacing a symlink would turn it into a regular file, so only a regular
    file is accepted.
    """
    try:
        status = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(status.st_mode):
        raise refuse(
            codes.SECRETS_REFUSED,
            "The encrypted file must be a regular file, not a symlink.",
            field=f"secrets/{container}.enc.yaml",
            suggestion=f"Restore secrets/{container}.enc.yaml as a regular file "
            "from a trusted commit.",
        )
    return path.read_bytes(), stat.S_IMODE(status.st_mode)


@app.command("remove")
@secrets_command("secrets remove", NAME_CODES)
def remove_secret(
    name: Annotated[
        str, typer.Argument(help="The stored name, including an undeclared one.")
    ],
    container: Annotated[
        str, typer.Option("--container", help="The one container to change.")
    ],
    dry_run: Annotated[
        bool, typer.Option("--dry-run", help="Preview names only, without a key.")
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Remove one stored sops name atomically. Never prints or previews values.

    The person who approves each run is the control: the agent settings ask before
    `mb secrets remove`, dry run included, because it rewrites an encrypted file.

    Example: mb secrets remove OPENAI_API_KEY --container jobs --dry-run --json
    """
    project = project_here()
    provider = provider_for(project)
    if not isinstance(provider, SopsProvider):
        raise refuse(
            codes.SECRETS_REFUSED,
            "Removal requires the sops provider.",
            field="secrets.provider",
            suggestion="Remove the name in the provider's own settings.",
        )
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
        raise refuse(
            codes.SECRETS_REFUSED,
            "Expected a stored environment name.",
            field="name",
            suggestion="Use a name listed by mb secrets check.",
        )
    path = provider.file(container)
    before = stored_state(path, container)
    if before is None or name not in provider.names(container):
        raise refuse(
            codes.SECRETS_UNKNOWN_NAME,
            "That name is not stored for this container.",
            field="name",
            suggestion="Run mb secrets check to find stored names.",
        )
    if not dry_run:
        content, mode = before
        # Only ciphertext is staged. A failed unset leaves the original untouched.
        with tempfile.TemporaryDirectory(dir=path.parent) as scratch:
            staged = Path(scratch) / path.name
            staged.write_bytes(content)
            provider.sops(
                ["unset", str(staged), f"[{json.dumps(name)}]"], stdin="", value=""
            )
            # Replacing a file another writer just saved would lose its key.
            if stored_state(path, container) != before:
                raise refuse(
                    codes.SECRETS_REFUSED,
                    "The encrypted file changed while the name was being removed.",
                    field=f"secrets/{container}.enc.yaml",
                    suggestion="Nothing was removed. Run mb secrets remove again.",
                )
            staged.chmod(mode)
            staged.replace(path)
    emit(
        "secrets remove",
        Result(
            changed=(f"{container}/{name}",),
            details={"name": name, "container": container, "dry_run": dry_run},
        ),
        json_output=json_output,
        text=f"{'Would remove' if dry_run else 'Removed'} {name} from {container}.",
    )


@app.command()
@secrets_command("secrets check", (codes.SECRETS_CHECK,))
def check(
    runtime: Annotated[
        bool,
        typer.Option(
            help="Inspect mount metadata for all five Infisical native monitors, "
            "without a provider call."
        ),
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Fail unless every required name is set for every container that uses it.

    Fails too when two containers hold the same value for a name each must hold
    its own of, comparing hashes of the values and never showing one. Native
    holders of a shared name must agree. Under sops and infisical, refuses
    stored names the manifest does not give that container's environment,
    including host-held names and names inactive for stack.yml.
    Names past their rotate_days are listed as warnings and do not fail it.
    --runtime checks Docker mount metadata only, including stopped containers.
    It makes no provider call and does not attest runtime bytes or process settings.

    Example: mb secrets check --json
    """
    project = project_here()
    if runtime:
        if project.stack.secrets_provider != "infisical":
            raise refuse(
                codes.SECRETS_REFUSED,
                "Runtime volume verification requires Infisical.",
                field="secrets.provider",
                value=project.stack.secrets_provider,
                suggestion="Run mb secrets check without --runtime for this provider. "
                "Its reviewed host Compose setup owns the runtime binds.",
            )
        check_compose_project(project, "mb secrets check --runtime")
        from metrics_book.secrets.runtime import check_mounts

        checked = check_mounts(
            project.stack.name,
            {n: v for n, v in os.environ.items() if n in COMPOSE_ENVIRONMENT},
        )
        emit(
            "secrets check",
            Result(details={"checked": checked}),
            json_output=json_output,
            text=f"Checked {checked} native monitor mounts.",
        )
    provider_name = project.stack.secrets_provider
    whole = load_manifest(project.root)
    manifest = whole.applying_to(project.stack)
    provider = provider_for(project)
    listed = statuses(manifest, provider)
    unknown = (
        unknown_names(manifest, provider)
        if provider_name in ("sops", "infisical")
        else []
    )
    # Unknown names need no decryption; env holds one environment for every container.
    shared = (
        [] if provider_name == "env" or unknown else shared_values(manifest, provider)
    )
    misplaced = (
        misplaced_names(manifest, provider)
        if provider_name in ("sops", "infisical")
        else []
    )
    mismatched = (
        mismatched_native_values(manifest, provider)
        if provider_name in ("sops", "infisical")
        else []
    )
    missing = [
        {"container": container, "name": entry["name"]}
        for container, entries in listed.items()
        for entry in entries
        if entry["required"] and not entry["set"] and not entry.get("held_by")
    ]
    overdue = overdue_names(manifest, provider, listed)
    restore_missing = [
        {
            "container": "restore",
            "name": entry["name"],
            "reason": "restore test needs this secret; "
            "run mb secrets init and set it for restore",
        }
        for entry in listed["restore"]
        if not entry["set"] and not entry.get("held_by")
    ]
    lines = [ENV_NOTE] if provider_name == "env" else []
    lines += [f"mismatched native credential  {entry['name']}" for entry in mismatched]
    lines += [f"missing  {gap['container']}  {gap['name']}" for gap in missing]
    lines += [f"restore test needs  {gap['name']} (warning)" for gap in restore_missing]
    lines += [f"same value  {n}  {', '.join(c)}" for n, c in shared]
    lines += [
        f"not in secrets.yml  {s['container']}  {json.dumps(s['name'])[1:-1]}"
        for s in unknown
    ]
    lines += [f"held by the host  {h['container']}  {h['name']}" for h in misplaced]
    lines += [
        f"overdue (warning)  {o['container']}  {o['name']}  due {o['due']}"
        for o in overdue
    ]
    problems: dict[str, Sequence[object]] = {
        "mismatched": mismatched,
        "missing": missing,
        "shared": shared,
        "unknown": unknown,
        "misplaced": misplaced,
    }
    refusals = tuple(
        Refusal(
            codes.SECRETS_CHECK,
            kind,
            len(found),
            "stored names must be declared for this container's environment"
            if kind == "unknown"
            else "every required secret is set once, for the container that uses it",
            "Remove undeclared names: for sops, ask a person to run mb secrets "
            "remove <name> --container <container>; for Infisical, ask a person to "
            "delete them from the container's Infisical folder."
            if kind == "unknown"
            else "mb secrets list shows each; mb secrets set <name> sets one",
        )
        for kind, found in problems.items()
        if found
    )
    if not refusals and not overdue:
        lines.append("Every required secret is set.")
    elif not refusals:
        lines.append("Every required secret is set; some are overdue.")
    details = {
        "passed": not refusals,
        "restore_missing": restore_missing,
        "provider": provider_name,
        "mismatched": mismatched,
        "missing": missing,
        "shared": [{"name": n, "containers": c} for n, c in shared],
        "shared_checked": provider_name != "env" and not unknown,
        "unknown": unknown,
        "misplaced": misplaced,
        "overdue": overdue,
    }
    finish(
        "secrets check",
        Result(refusals=refusals, details=details),
        lines,
        json_output=json_output,
    )


def overdue_names(
    manifest: SecretsManifest,
    provider: SecretsProvider,
    listed: dict[str, list[dict[str, object]]],
) -> list[dict[str, object]]:
    """Each set name whose recorded set date is older than its rotate_days."""
    now = datetime.now(UTC)
    overdue: list[dict[str, object]] = []
    for container, entries in listed.items():
        for entry in entries:
            secret = manifest.get(str(entry["name"]))
            stamp = (
                provider.set_at(container, secret.name)
                if secret and entry["set"]
                else None
            )
            if secret and stamp and stamp + timedelta(days=secret.rotate_days) < now:
                due = stamp + timedelta(days=secret.rotate_days)
                overdue.append(
                    {
                        "container": container,
                        "name": secret.name,
                        "set_at": moment(stamp),
                        "due": moment(due),
                        "rotate_days": secret.rotate_days,
                    }
                )
    return overdue


def shared_values(
    manifest: SecretsManifest, provider: SecretsProvider
) -> list[tuple[str, list[str]]]:
    """Each per-container name, with the containers that hold one value for it."""
    shared: list[tuple[str, list[str]]] = []
    for secret in manifest.secrets:
        if not secret.per_container or secret.held_by:
            continue
        holders: dict[str, list[str]] = {}
        for container in secret.used_by:
            if secret.name in provider.names(container):
                digest = provider.digest(container, secret.name)
                holders.setdefault(digest, []).append(container)
        shared += [(secret.name, c) for c in holders.values() if len(c) > 1]
    return shared
