"""mb secrets provision: every Postgres role password of a new deployment, and the
logins built from them, placed where each provider's containers read them.

Values go to the host file and the provider and nowhere else: what leaves this
module is names and paths.
"""

import errno
import ipaddress
import os
import re
import shutil
import stat
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, replace
from pathlib import Path
from secrets import token_hex
from typing import Literal
from urllib.parse import quote

from metrics_book.dev.stack import ROLE_PASSWORD_BYTES, ROLE_PASSWORD_NAMES
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import filesystem
from metrics_book.project import Project
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.warehouse_traits import warehouse_has_sync_reader_role
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.keys import (
    age_keygen,
    generate_backup_identity,
    refuse_a_committable,
)
from metrics_book.secrets.manifest import (
    NATIVE_CONTAINERS,
    SecretsManifest,
    SecretSpec,
    load_manifest,
)
from metrics_book.secrets.providers import (
    EnvProvider,
    InfisicalProvider,
    SecretsProvider,
    SopsProvider,
)

# A seam for tests, which need values they can search the output for.
make_value: Callable[[int], str] = token_hex


# The live server takes --postgres-host; compose names the sandbox restore_sandbox.
type Server = Literal["postgres", "restore_sandbox"]
# dsn: postgres_exporter's form, with its TLS choice spelled out; password: the
# password alone, as libpq reads PGPASSWORD.
type Form = Literal["url", "dsn", "password"]


@dataclass(frozen=True)
class RoleUrl:
    container: str  # the service that holds it
    name: str  # its environment name in that service
    role: str
    password: str  # the role password's name in the operator host file
    database: str
    server: Server = "postgres"
    form: Form = "url"


def row(
    container: str,
    name: str,
    role: str,
    database: str,
    server: Server = "postgres",
    form: Form = "url",
) -> RoleUrl:
    """A login whose password is the role's own, as ROLE_PASSWORD_NAMES names it."""
    password = f"{role.upper()}_PASSWORD"
    return RoleUrl(container, name, role, password, database, server, form)


# The logins stack/dev/compose.dev.yml builds; test_provision.py fails on a difference.
ROLE_URLS = (
    row("api", "DATABASE_URL", "api_rw", "metrics_book"),
    row("api", "MIGRATOR_DATABASE_URL", "migrator", "metrics_book"),
    row("api", "AUDIT_DATABASE_URL", "audit_writer", "metrics_book"),
    row("jobs", "DATABASE_URL", "jobs_rw", "metrics_book"),
    row("jobs", "WAREHOUSE_DATABASE_URL", "warehouse", "warehouse"),
    row("jobs", "WAREHOUSE_PUBLISHER_DATABASE_URL", "warehouse_publisher", "warehouse"),
    row("jobs", "WAREHOUSE_READER_DATABASE_URL", "warehouse_reader", "warehouse"),
    row(
        "jobs",
        "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
        "warehouse_diagnostics",
        "warehouse",
    ),
    row(
        "jobs",
        "BENCHMARK_WAREHOUSE_DATABASE_URL",
        "benchmark_owner",
        "warehouse_benchmark",
    ),
    row("jobs", "BACKUP_DATABASE_URL", "backup_reader", "metrics_book"),
    # The sandbox's superuser: compose passes its password as POSTGRES_PASSWORD.
    RoleUrl(
        "restore",
        "RESTORE_ADMIN_DATABASE_URL",
        "postgres",
        "RESTORE_ADMIN_PASSWORD",
        "postgres",
        "restore_sandbox",
    ),
    row("restore", "RESTORE_REQUEST_DATABASE_URL", "jobs_rw", "metrics_book"),
    row(
        "restore",
        "RESTORE_DATABASE_URL",
        "restore_owner",
        "restore_sandbox",
        "restore_sandbox",
    ),
    row("serve_init", "WAREHOUSE_READER_DATABASE_URL", "warehouse_reader", "warehouse"),
    row("anfra", "PGPASSWORD", "warehouse_reader", "warehouse", form="password"),
    row(
        "postgres_exporter",
        "DATA_SOURCE_NAME",
        "postgres_exporter",
        "metrics_book",
        form="dsn",
    ),
)
DELIVERY_ROLE_URLS = (
    row("jobs", "SYNC_GRANT_DATABASE_URL", "sync_grant_consumer", "metrics_book"),
    row(
        "jobs", "SYNC_RESULT_WRITER_DATABASE_URL", "sync_result_writer", "metrics_book"
    ),
    row(
        "jobs",
        "WAREHOUSE_EXPORT_READER_DATABASE_URL",
        "warehouse_export_reader",
        "warehouse",
    ),
)


def delivery_logins(project: Project) -> tuple[RoleUrl, ...]:
    if project.syncs:
        return DELIVERY_ROLE_URLS[
            : 3 if warehouse_has_sync_reader_role(project.stack.warehouse.type) else 2
        ]
    if has_connection_actions(project.root) or any(
        project.stack.notifications.get(channel) is True
        for channel in ("email", "slack")
    ):
        return DELIVERY_ROLE_URLS[:1]
    raise refuse(
        codes.USAGE_CONFLICT,
        "--enable-delivery needs a declared connection action, "
        "notification channel or sync",
        field="--enable-delivery",
        value=True,
        suggestion="Declare the outbound feature in the reviewed project first",
        exit_code=2,
    )


# What compose reads from the host at the first start of postgres and restore_sandbox.
HOST_NAMES: tuple[str, ...] = ROLE_PASSWORD_NAMES
HOST_FILE_MODE = 0o600
OVERRIDE_HEADER = (
    "# mb secrets provision wrote this. Names only. Keep it outside the project.\n"
)
SUFFIXES = {"--host-env": ".env", "--compose-override": ".override.yml"}
HOST_LINE = re.compile(r"([A-Z][A-Z0-9_]*)=([^\s\"'$]*)")
HOST_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9.-]{0,252}")
LINK_RULE = (
    "is a symbolic link: mb writes these only to the regular file the path names, "
    "never through a link to another"
)


@dataclass(frozen=True)
class ProvisionOutcome:
    """Names and paths: nothing here is a value."""

    host_env: Path
    host_env_mode: int | None  # the file's mode before, None when there was none
    compose_override: Path | None
    generated: tuple[str, ...]
    kept: tuple[str, ...]
    provider_set: tuple[tuple[str, str], ...]
    provider_kept: tuple[tuple[str, str], ...]
    skipped: tuple[tuple[str, str], ...]
    changed: tuple[str, ...]
    delivery_roles: tuple[str, ...]


def stopped(error: SecretsError | RefusalError, changed: Sequence[str]) -> RefusalError:
    """The provider refused after files were written; the rule names each one."""
    written = ", ".join(changed) if changed else "nothing"
    after = f" Written before it stopped: {written}; a re-run sets what is missing."
    if isinstance(error, RefusalError):
        return RefusalError(
            [replace(each, rule=each.rule + after) for each in error.refusals],
            error.message,
            error.exit_code,
            details=error.details,
            changed=tuple(changed),
        )
    suggestion = "fix what the provider reports, then run the same command again"
    refusal = Refusal(
        codes.SECRETS_REFUSED, "secrets.provider", None, f"{error}{after}", suggestion
    )
    return RefusalError([refusal], changed=tuple(changed))


def role_url(entry: RoleUrl, password_value: str, host: str) -> str:
    if entry.form == "password":
        return password_value
    dsn = entry.form == "dsn"
    scheme, query = ("postgresql", "?sslmode=disable") if dsn else ("postgres", "")
    password = quote(password_value, safe="")
    return f"{scheme}://{entry.role}:{password}@{host}:5432/{entry.database}{query}"


def host_name(container: str, name: str) -> str:
    """The name the env provider's host file holds a container's value under.

    compose.yml passes a native container's names from the host by name, and
    VictoriaMetrics and vmalert read theirs only that way. api and jobs each hold
    their own DATABASE_URL, so an entrypoint container's name is qualified and the
    compose override maps it back.
    """
    return name if container in NATIVE_CONTAINERS else f"{container.upper()}_{name}"


def generated_values(
    secret: SecretSpec, containers: Sequence[str], make: Callable[[int], str]
) -> dict[str, str]:
    """One value, or for a name each container holds its own of, one per container."""
    if secret.per_container:
        return {container: make(secret.generate) for container in containers}
    value = make(secret.generate)
    return dict.fromkeys(containers, value)


def missing_generated(
    manifest: SecretsManifest, provider: SecretsProvider
) -> list[tuple[SecretSpec, tuple[str, ...]]]:
    """Each name marked generate, with the containers that hold no value for it:
    what mb secrets generate --missing makes. A shared name some containers hold
    is left to split_shared: a new value would differ from theirs."""
    missing = [
        (
            secret,
            tuple(c for c in secret.used_by if secret.name not in provider.names(c)),
        )
        for secret in manifest.secrets
        if secret.generate
    ]
    return [
        (secret, containers)
        for secret, containers in missing
        if containers
        and (secret.per_container or len(containers) == len(secret.used_by))
    ]


def split_shared(
    manifest: SecretsManifest, provider: SecretsProvider
) -> list[tuple[SecretSpec, tuple[str, ...], tuple[str, ...]]]:
    """Each shared generate name some of its containers hold and others lack, with
    the holders and the lacking. Under sops the held value is encrypted, so a
    generated one cannot match it without a value being read."""
    split = []
    for secret in manifest.secrets:
        if not secret.generate or secret.per_container:
            continue
        held = tuple(c for c in secret.used_by if secret.name in provider.names(c))
        if held and len(held) < len(secret.used_by):
            lacking = tuple(c for c in secret.used_by if c not in held)
            split.append((secret, held, lacking))
    return split


def split_refusal(
    split: Sequence[tuple[SecretSpec, tuple[str, ...], tuple[str, ...]]],
    changed: Sequence[str],
) -> RefusalError:
    """One refusal per split name; `changed` is what the other names wrote."""
    refusals = [
        Refusal(
            codes.SECRETS_SHARED_SPLIT,
            secret.name,
            ", ".join(lacking),
            f"{secret.name} must hold one value in every container that uses it, "
            f"and {', '.join(held)} already hold it while {', '.join(lacking)} do "
            "not. A new value would differ, so none was written for it.",
            f"mb secrets copy {secret.name} --container {held[0]}, then "
            f"mb secrets set {secret.name} --container <container> --from-clipboard "
            f"for each of: {', '.join(lacking)}",
        )
        for secret, held, lacking in split
    ]
    return RefusalError(refusals, changed=tuple(changed))


def provision(
    project: Project,
    provider: SecretsProvider,
    host_env: Path,
    compose_override: Path | None,
    postgres_host: str,
    *,
    dry_run: bool,
    enable_delivery: bool = False,
) -> ProvisionOutcome:
    """Adds each missing role password to host_env, and places every login.

    A value host_env already holds is kept, since Postgres made its role with it at
    the first start. Under sops each login is set in its container's file; under
    env it goes in host_env too, and compose_override maps the names. Raises a
    RefusalError before writing anything when a path or the provider is refused,
    and ProvisionIncompleteError when the provider refuses after the files.
    """
    if isinstance(provider, InfisicalProvider):
        raise refuse(
            codes.SECRETS_PROVISION_UNSUPPORTED,
            "mb secrets provision writes to sops or the env provider's host file; "
            "infisical's machine identities and access rules are a person's setup",
            field="secrets.provider",
            value="infisical",
            suggestion="Set each name with infisical; "
            "mb secrets list --json lists them",
        )
    env = isinstance(provider, EnvProvider)
    selected_delivery = delivery_logins(project) if enable_delivery else ()
    if (env or enable_delivery) != (compose_override is not None):
        raise refuse(
            codes.USAGE_CONFLICT,
            "--compose-override is required for env or --enable-delivery: it maps "
            "the host file's names to each service's own",
            field="--compose-override",
            value=str(compose_override) if compose_override else None,
            suggestion=f"/etc/metrics-book/{project.stack.name}.override.yml"
            if env or enable_delivery
            else "leave out --compose-override",
            exit_code=2,
        )
    if compose_override is not None and same_file(host_env, compose_override):
        raise refuse(
            codes.USAGE_CONFLICT,
            "--host-env and --compose-override must be two files: the override "
            "would replace every password",
            field="--compose-override",
            value=str(compose_override),
            suggestion=f"/etc/metrics-book/{project.stack.name}.override.yml",
            exit_code=2,
        )
    live_host = url_host(postgres_host)
    for flag, path in (
        ("--host-env", host_env),
        ("--compose-override", compose_override),
    ):
        if path is not None:
            check_target(project, flag, path)

    manifest = load_manifest(project.root).applying_to(project.stack)
    applying = {(c, secret.name) for secret in manifest.secrets for c in secret.used_by}
    logins = [each for each in ROLE_URLS if (each.container, each.name) in applying]
    logins.extend(selected_delivery)
    generating = [secret for secret in manifest.secrets if secret.generate]
    existing, mode = read_host_file(project, host_env)
    # A password already there wins: Postgres made its role with it. An empty one
    # is none, and the new line comes last, which is the one compose reads.
    values = host_values(host_env, existing)
    present = {n: v for n, v in values.items() if v}
    if present.get("MB_DELIVERY_ROLES") and not enable_delivery:
        raise refuse(
            codes.USAGE_CONFLICT,
            "This host file already opts in to delivery; preserve the explicit opt-in",
            field="--enable-delivery",
            value=False,
            suggestion="Repeat the command with --enable-delivery",
            exit_code=2,
        )
    for entry in selected_delivery:
        if entry.password in present and not re.fullmatch(
            r"[0-9a-f]{48}", present[entry.password]
        ):
            raise refuse(
                codes.SECRETS_FORMAT,
                "The delivery role password must be a provisioned "
                "24-byte hexadecimal value",
                field=entry.password,
                value="invalid",
                suggestion="Restore the provisioned entry from secure storage",
            )
        delivery_held = (
            host_name(entry.container, entry.name) in present
            if env
            else entry.name in provider.names(entry.container)
        )
        if delivery_held and entry.password not in present:
            raise refuse(
                codes.SECRETS_FORMAT,
                "A delivery URL exists without its matching host role password",
                field=entry.password,
                value="missing",
                suggestion="Restore the matching role password before provisioning",
            )
    database_host = live_host.strip("[]").lower()
    allowed = [
        host.strip().lower()
        for host in values.get("DATABASE_ALLOWED_HOSTS", database_host).split(",")
    ]
    bad_position = next(
        (position for position, host in enumerate(allowed, 1) if not is_tcp_host(host)),
        None,
    )
    if bad_position is not None or database_host not in allowed:
        raise refuse(
            codes.SECRETS_DATABASE_ALLOWED_HOSTS,
            "DATABASE_ALLOWED_HOSTS must list TCP host names or IP addresses "
            "and include the provisioned Postgres host"
            + (
                f"; entry {bad_position} is invalid" if bad_position is not None else ""
            ),
            field="DATABASE_ALLOWED_HOSTS",
            value=database_host,
            suggestion="use comma-separated TCP hosts including "
            f"{database_host} for DATABASE_ALLOWED_HOSTS in {host_env}, then retry",
        )
    password_names = (*HOST_NAMES, *(entry.password for entry in selected_delivery))
    added = {
        name: make_value(ROLE_PASSWORD_BYTES)
        for name in password_names
        if name not in present
    }
    passwords = {**present, **added}

    def login(entry: RoleUrl) -> str:
        host = live_host if entry.server == "postgres" else entry.server
        return role_url(entry, passwords[entry.password], host)

    kept = [name for name in password_names if name in present]
    if "DATABASE_ALLOWED_HOSTS" in present:
        kept.append("DATABASE_ALLOWED_HOSTS")
    elif live_host != "postgres":
        added["DATABASE_ALLOWED_HOSTS"] = live_host.strip("[]")
    mapped: dict[str, dict[str, str]] = {}
    if selected_delivery:
        delivery_mode = ("consumer", "sync", "sync_postgres")[
            len(selected_delivery) - 1
        ]
        if present.get("MB_DELIVERY_ROLES") == delivery_mode:
            kept.append("MB_DELIVERY_ROLES")
        else:
            added["MB_DELIVERY_ROLES"] = delivery_mode
        mapped["postgres"] = {
            "MB_DELIVERY_ROLES": "MB_DELIVERY_ROLES",
            **{entry.password: entry.password for entry in selected_delivery},
        }
    split: list[tuple[SecretSpec, tuple[str, ...], tuple[str, ...]]] = []
    to_set: list[tuple[str, str, str]] = []
    provider_kept: list[tuple[str, str]] = []
    if env:
        placed = [(each.container, each.name) for each in logins]
        placed += [(c, secret.name) for secret in generating for c in secret.used_by]
        placed += [("restore", "BACKUP_AGE_IDENTITY"), ("jobs", "BACKUP_AGE_RECIPIENT")]
        backup_names = ("BACKUP_AGE_IDENTITY", "JOBS_BACKUP_AGE_RECIPIENT")
        held = [name for name in backup_names if name in present]
        if held and len(held) != len(backup_names):
            missing = next(name for name in backup_names if name not in present)
            raise refuse(
                codes.SECRETS_BACKUP_PAIR_INCOMPLETE,
                "backup identity pair is incomplete; restore the missing entry "
                "from secure storage",
                field="--host-env",
                value=missing,
                suggestion="restore both backup entries from secure storage, "
                "then retry",
            )
        if shutil.which("age-keygen") is None:
            raise refuse(
                codes.SECRETS_BACKUP_KEYGEN_REQUIRED,
                "age-keygen is not installed",
                field="--host-env",
                value="BACKUP_AGE_IDENTITY",
                suggestion="install age, then retry",
            )
        if held:
            try:
                recipient = age_keygen(
                    ["-y"], input_value=present[backup_names[0]]
                ).strip()
            except SecretsError:
                raise refuse(
                    codes.SECRETS_BACKUP_PAIR_MISMATCH,
                    "backup identity does not match its public recipient",
                    field="BACKUP_AGE_IDENTITY",
                    value="JOBS_BACKUP_AGE_RECIPIENT",
                    suggestion="restore a matching backup identity pair from "
                    "secure storage",
                ) from None
            if recipient != present[backup_names[1]]:
                raise refuse(
                    codes.SECRETS_BACKUP_PAIR_MISMATCH,
                    "backup identity does not match its public recipient",
                    field="BACKUP_AGE_IDENTITY",
                    value="JOBS_BACKUP_AGE_RECIPIENT",
                    suggestion="restore a matching backup identity pair from "
                    "secure storage",
                )
        if not held:
            if dry_run:
                added.update(dict.fromkeys(backup_names, ""))
            else:
                pair = generate_backup_identity()
                added.update(
                    zip(backup_names, (pair.identity, pair.recipient), strict=True)
                )
        for container, name in placed:
            if container not in NATIVE_CONTAINERS:
                mapped.setdefault(container, {})[name] = host_name(container, name)
        lines = dict.fromkeys(host_name(container, name) for container, name in placed)
        kept += [line for line in lines if line in present]
        for entry in logins:
            line = host_name(entry.container, entry.name)
            if (
                entry in selected_delivery
                and line in present
                and present[line] != login(entry)
            ):
                raise refuse(
                    codes.SECRETS_FORMAT,
                    "The delivery URL differs from its provisioned "
                    "role password or host",
                    field=line,
                    value="mismatch",
                    suggestion="Restore the matching host-file URL and role password",
                )
            if line not in present:
                added[line] = login(entry)
        for secret in generating:
            added.update(env_generated(secret, present))
    else:
        for entry in logins:
            if entry.name in provider.names(entry.container):
                provider_kept.append((entry.container, entry.name))
            else:
                to_set.append((entry.container, entry.name, login(entry)))
        for secret, targets in missing_generated(manifest, provider):
            made = generated_values(secret, targets, make_value)
            to_set += [(c, secret.name, value) for c, value in made.items()]
        split = split_shared(manifest, provider)
    changed: list[str] = []
    if not dry_run:
        try:
            # Names first: should the host file's write fail, nothing secret moved.
            if compose_override is not None:
                write_override(compose_override, mapped)
                changed.append(str(compose_override))
            if added or mode != HOST_FILE_MODE:
                # An edit can drop the last newline; the next line would join it.
                before = existing.removesuffix("\n") + "\n" if existing else ""
                new = "".join(f"{name}={value}\n" for name, value in added.items())
                replace_file(host_env, before + new, HOST_FILE_MODE)
                changed.append(str(host_env))
            for container, name, value in to_set:
                provider.set(container, name, value)
                # Only sops reaches here: env's to_set is empty, infisical is refused.
                if isinstance(provider, SopsProvider):
                    written = str(provider.file(container))
                    if written not in changed:
                        changed.append(written)
        except OSError as error:
            raise filesystem(error, tuple(changed)) from None
        except (SecretsError, RefusalError) as error:
            raise stopped(error, changed) from None
    if split:
        raise split_refusal(split, changed)
    return ProvisionOutcome(
        host_env=host_env,
        host_env_mode=mode,
        compose_override=compose_override,
        generated=tuple(added),
        kept=tuple(kept),
        provider_set=tuple((container, name) for container, name, _ in to_set),
        provider_kept=tuple(provider_kept),
        skipped=tuple(
            (each.container, each.name) for each in ROLE_URLS if each not in logins
        ),
        changed=tuple(changed),
        delivery_roles=tuple(entry.role for entry in selected_delivery),
    )


def env_generated(secret: SecretSpec, present: Mapping[str, str]) -> dict[str, str]:
    """The host file lines a name marked generate lacks, with their new values.

    A name the containers share takes the value one of them already has:
    VictoriaMetrics checks the one password api, jobs and vmalert send.
    """
    lines = {
        container: host_name(container, secret.name) for container in secret.used_by
    }
    missing = [container for container, line in lines.items() if line not in present]
    known = [present[line] for line in lines.values() if line in present]
    if not missing:
        return {}
    made = (
        dict.fromkeys(missing, known[0])
        if known and not secret.per_container
        else generated_values(secret, missing, make_value)
    )
    return {lines[container]: value for container, value in made.items()}


def is_tcp_host(host: str) -> bool:
    if re.fullmatch(r"[a-f0-9:]+", host) and ":" in host:
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            return False
        return True
    return len(host) <= 253 and all(
        re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
        for label in host.split(".")
    )


def url_host(host: str) -> str:
    """The host as a URL holds it. Anything but a host name or an IP address is
    refused: under env each URL is a line of the host file."""
    refusal = refuse(
        codes.USAGE,
        "--postgres-host must be a host name or an IP address",
        field="--postgres-host",
        value=host,
        suggestion="postgres",
        exit_code=2,
    )
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        if HOST_NAME.fullmatch(host):
            return host
        raise refusal from None
    # A scope ID may hold any character, a newline included.
    if address.version == 6 and address.scope_id is not None:
        raise refusal
    return f"[{address}]" if address.version == 6 else host


def same_file(one: Path, other: Path) -> bool:
    if one.resolve() == other.resolve():
        return True
    return one.exists() and other.exists() and one.samefile(other)


def path_refused(project: Project, flag: str, path: Path, rule: str) -> RefusalError:
    return refuse(
        codes.SECRETS_PROVISION_PATH_INSIDE,
        f"{flag} {rule}",
        field=flag,
        value=str(path),
        suggestion=f"/etc/metrics-book/{project.stack.name}{SUFFIXES[flag]}",
    )


def check_target(project: Project, flag: str, path: Path) -> None:
    """Refuses a path inside the project, a link, or one in a folder mb cannot write.

    Each folder above the path is compared with the project by device and inode,
    so another spelling of the project, such as other case on macOS, is caught.
    """
    folder = path.parent.resolve()
    root = project.root.stat()
    if any(
        os.path.samestat(root, each.stat())
        for each in (folder, *folder.parents)
        if each.exists()
    ):
        raise path_refused(
            project,
            flag,
            path,
            "must lie outside the project: Dokploy clears its checkout on every "
            "deploy, mb check refuses an override beside compose.yml, and a file "
            "in a repository can be committed",
        )
    if flag == "--host-env":
        try:
            refuse_a_committable(project, path)
        except SecretsError:
            raise refuse(
                codes.SECRETS_PROVISION_PATH_IN_GIT,
                "--host-env must be outside every git work tree because it "
                "contains secrets",
                field=flag,
                value=str(path),
                suggestion=host_env_suggestion(project),
            ) from None
    if path.is_symlink():
        raise path_refused(project, flag, path, LINK_RULE)
    if not os.access(folder, os.W_OK | os.X_OK):
        raise refuse(
            codes.FILESYSTEM,
            f"{flag} must be in a folder that exists and you may write to",
            field=flag,
            value=str(path),
            suggestion=f"create {folder} and make it writable by you",
        )


def host_env_suggestion(project: Project) -> str:
    """Suggests a host path only when no git work tree contains it."""
    name = f"{project.stack.name}.env"
    for folder in (
        Path.home() / "metrics-book",
        Path.home() / ".config" / "metrics-book",
        Path("/var/lib/metrics-book"),
    ):
        candidate = folder / name
        try:
            refuse_a_committable(project, candidate)
        except SecretsError:
            continue
        return str(candidate)
    return "choose a writable host file outside every git work tree"


def read_host_file(project: Project, path: Path) -> tuple[str, int | None]:
    """The host file's text and mode, or "" and None when there is none. Any file but
    a regular one the caller alone owns is refused: another's holds passwords they
    know."""
    try:
        # Without O_NONBLOCK a FIFO would hold the open until something wrote to it.
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return "", None
    except OSError as error:
        if error.errno != errno.ELOOP:
            raise
        raise path_refused(project, "--host-env", path, LINK_RULE) from None
    try:
        info = os.fstat(descriptor)
        regular = stat.S_ISREG(info.st_mode) and info.st_nlink == 1
        if not regular or info.st_uid != os.geteuid():
            rule = "must be a regular file you own with one link"
            raise path_refused(project, "--host-env", path, rule)
        if info.st_mode & 0o022:
            rule = "must not be writable by group or others"
            raise path_refused(project, "--host-env", path, rule)
        with open(descriptor, "rb", closefd=False) as file:
            data = file.read()
    finally:
        os.close(descriptor)
    try:
        return data.decode(), stat.S_IMODE(info.st_mode)
    except UnicodeDecodeError as error:
        raise unreadable(path, data.count(b"\n", 0, error.start) + 1) from None


def host_values(path: Path, text: str) -> dict[str, str]:
    """Each NAME=value line, read as compose reads it. A line compose would read
    another way is refused, so the logins hold the passwords Postgres gets."""
    values: dict[str, str] = {}
    for number, line in enumerate(text.split("\n"), start=1):
        if not line.strip() or line.startswith("#"):
            continue
        match = HOST_LINE.fullmatch(line)
        if match is None:
            raise unreadable(path, number)
        values[match[1]] = match[2]
    return values


def unreadable(path: Path, number: int) -> RefusalError:
    # The line number alone: the line's text may be a password.
    return refuse(
        codes.SECRETS_FORMAT,
        "each line of --host-env is blank, a # comment, or NAME=value with no "
        "space, quote or $ in the value",
        field="--host-env",
        value=number,
        suggestion=f"fix line {number} of {path}",
    )


def replace_file(path: Path, text: str, mode: int) -> None:
    """Writes a new file beside path and renames it over path, so a reader finds the
    old file or the whole new one, never a cut-off line. The folder is held by
    descriptor and synced, so a crash cannot bring the old file back."""
    folder = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temporary = f".{path.name}.{token_hex(8)}"
    try:
        descriptor = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
            dir_fd=folder,
        )
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            os.fchmod(file.fileno(), mode)
            file.write(text)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path.name, src_dir_fd=folder, dst_dir_fd=folder)
        os.fsync(folder)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temporary, dir_fd=folder)
        os.close(folder)


def write_override(path: Path, mapped: Mapping[str, Mapping[str, str]]) -> None:
    lines = ["services:"]
    for container, names in mapped.items():
        lines += [f"  {container}:", "    environment:"]
        lines += [
            f"      {name}: ${{{line}:?mb secrets provision writes this}}"
            for name, line in names.items()
        ]
    replace_file(path, OVERRIDE_HEADER + "\n".join(lines) + "\n", 0o644)
