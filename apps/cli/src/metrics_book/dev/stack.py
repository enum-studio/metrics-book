"""mb dev: the stack of a checkout, run with docker compose."""

import json
import os
import re
import secrets
import stat
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from uuid import UUID

import yaml

from metrics_book.assets import ASSETS
from metrics_book.dev import CHAIN_RUNNING, DevError
from metrics_book.dev.identity import DevIdentity, derive_dev_identity
from metrics_book.dev.images import (
    COMPOSE_FILE,
    Images,
    build_images,
    git_commit,
    project_images,
)
from metrics_book.dev.process import (
    CaptureTimeoutError,
    ComposeCommand,
    EnvironmentExecutor,
    Executor,
)
from metrics_book.dev.workspace import Workspace
from metrics_book.ops import CHAIN_PENDING
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import ProjectError, StackConfig, parse_stack
from metrics_book.project.warehouse_traits import warehouse_gateway
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.keys import generate_backup_identity

# The oldest Docker Engine the stack supports.
ENGINE_MINIMUM = 28

# The roles postgres and restore_sandbox make on their first start read these from
# their environment (stack/postgres/init and stack/postgres/sandbox).
ROLE_PASSWORD_NAMES = (
    "POSTGRES_PASSWORD",
    "MIGRATOR_PASSWORD",
    "API_RW_PASSWORD",
    "AUDIT_WRITER_PASSWORD",
    "JOBS_RW_PASSWORD",
    "WAREHOUSE_PASSWORD",
    "WAREHOUSE_PUBLISHER_PASSWORD",
    "WAREHOUSE_READER_PASSWORD",
    "WAREHOUSE_DIAGNOSTICS_PASSWORD",
    "BENCHMARK_OWNER_PASSWORD",
    "RESTORE_OWNER_PASSWORD",
    "RESTORE_ADMIN_PASSWORD",
    "BACKUP_READER_PASSWORD",
    "POSTGRES_EXPORTER_PASSWORD",
)
ROLE_PASSWORD_BYTES = 24
# What mb dev up writes: the roles' passwords, and the AUTH_SECRET the api
# signs its cookies with. They are throwaway, for this checkout's stack only.
PASSWORD_NAMES = (
    *ROLE_PASSWORD_NAMES,
    "AUTH_SECRET",
    "VICTORIAMETRICS_PASSWORD",
    "VICTORIAMETRICS_ADMIN_KEY",
)
PASSWORDS_FILE = Path(".metrics_book/state/dev/passwords.env")
DEVELOPER_KEYS_FILE = ".env.local"
RECEIVER_ENV_FILE = Path(".metrics_book/state/dev/receiver.env")
# jobs' and anfra's limits, sized from the Docker host at every `mb dev up` as
# `mb sizing apply` sizes a deployment (docs/decisions/runner.md).
SIZING_ENV_FILE = Path(".metrics_book/state/dev/sizing.env")
PROFILE_STATE = Path(".metrics_book/state/dev/monitoring_profile")
# Room for what a tar stream adds around one file: headers and closing blocks.
ARCHIVE_OVERHEAD = 64 * 1024


@dataclass(frozen=True)
class Stack:
    """A project's compose stack, reached the way mb dev reaches it."""

    root: Path
    identity: DevIdentity
    images: Images
    overlay: Path
    env_files: tuple[Path, ...]
    with_monitoring: bool = False
    with_previews: bool = False
    sample_data_request_id: str | None = None
    preview_refusal: DevError | None = None
    changed: tuple[str, ...] = ()
    app_origins: tuple[tuple[str, str], ...] = ()

    @property
    def previews(self) -> dict[str, object]:
        error = self.preview_refusal
        return {
            "enabled": self.with_previews,
            **(
                {
                    "code": str(error).partition(":")[0],
                    "suggestion": error.suggestion
                    or str(error).partition(":")[2].strip(),
                }
                if error
                else {}
            ),
        }

    @property
    def url(self) -> str:
        return f"http://localhost:{self.identity.port}"

    @property
    def connector_url(self) -> str:
        return f"{self.url}/api/mcp"

    def config(self) -> StackConfig:
        """stack.yml, which an open demo may leave without search."""
        return parse_stack(
            (self.root / "stack.yml").read_text(),
            allow_missing_search=(self.root / "access/anonymous.yml").exists(),
        )

    def environment(self) -> dict[str, str]:
        from metrics_book.dev.monitoring import PREVIEW_ENV_FILE

        subnet = (
            int(self.identity.project_name.removeprefix("mb_").split("-")[0], 16)
            % 65536
        )
        return {
            **self.images.environment(),
            "MB_API_PORT": str(self.identity.port),
            "MB_DEV_SUBNET_PREFIX": f"10.{subnet // 256}.{subnet % 256}",
            "MB_DEV_PREVIEW_ENV_FILE": str(PREVIEW_ENV_FILE)
            if self.with_previews
            else "/dev/null",
            **(
                {
                    "APP_ORIGINS": ",".join(
                        f"{name}={origin}" for name, origin in self.app_origins
                    )
                }
                if self.app_origins
                else {}
            ),
            **(
                {
                    "MB_DEV_VICTORIAMETRICS_URL": "http://victoriametrics:8428",
                    "MB_DEV_GATUS_URL": "http://gatus:8080",
                    "ALERT_RECEIVER": self.config().monitoring.get(
                        "alert_receiver", "webhook"
                    ),
                }
                if self.with_monitoring
                else {}
            ),
        }

    def compose(self, *arguments: str) -> ComposeCommand:
        """A docker compose command on the project's file and the dev overlay.

        --project-directory makes every relative path in both files, the
        project's binds and .env.local among them, relative to the project.
        """
        from metrics_book.dev.monitoring import PREVIEW_ENV_FILE
        from metrics_book.dev.test_resources import compose_ownership

        prefix = (
            "docker",
            "compose",
            "--project-name",
            self.identity.project_name,
            "--project-directory",
            str(self.root),
            *(
                option
                for env_file in self.env_files
                for option in ("--env-file", str(env_file))
            ),
            "--file",
            str(self.root / COMPOSE_FILE),
            *(
                ["--file", str(self.root / "compose.warehouse_gateway.yml")]
                if warehouse_gateway(self.config().warehouse.type)
                else []
            ),
            "--file",
            str(self.overlay),
            *(["--profile", "restarts_only"] if self.with_monitoring else []),
        )
        prefix += compose_ownership(self.root, prefix)
        return ComposeCommand(
            (*prefix, *arguments),
            (*prefix, "config", "--quiet"),
            (
                *self.env_files,
                self.root / DEVELOPER_KEYS_FILE,
                *((self.root / PREVIEW_ENV_FILE,) if self.with_previews else ()),
            ),
        )


def check_env_file(root: Path, path: Path, *, optional: bool = False) -> None:
    path = root / path
    field = str(path.relative_to(root)) if path.is_relative_to(root) else str(path)
    invalid_file = DevError(
        f"{field} must be a readable regular file without symlinks "
        "at its final component",
        field=field,
        suggestion=f"Remove the link or special file; create a regular {field}",
    )
    try:
        # NONBLOCK lets fstat refuse a FIFO without waiting for a writer.
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if optional:
            return
        raise invalid_file from None
    except OSError:
        raise invalid_file from None
    try:
        with os.fdopen(descriptor, "rb") as file:
            if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                raise invalid_file
            for number, raw in enumerate(file, 1):
                invalid_line = DevError(
                    f"{field} line {number} must be blank, a comment or "
                    "NAME=value in UTF-8 (export is optional)",
                    field=field,
                    value=number,
                    suggestion="Keep one NAME=value per line; remove bare or "
                    "multiline values; keep preview keys in report_preview.env",
                )
                try:
                    line = raw.decode("utf-8").strip()
                except UnicodeError:
                    raise invalid_line from None
                if not line or line.startswith("#"):
                    continue
                match = re.match(r"(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
                if not match:
                    raise invalid_line
                value = line[match.end() :].lstrip()
                quoted = re.match(
                    r"('(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\")(.*)$", value
                )
                if value.startswith(("'", '"')) and not quoted:
                    raise invalid_line
                if (
                    quoted
                    and quoted[2].strip()
                    and not quoted[2].lstrip().startswith("#")
                ):
                    raise invalid_line
                if "$" in value and not (quoted and value.startswith("'")):
                    raise DevError(
                        f"{field} line {number} must single-quote values containing $",
                        field=field,
                        value=number,
                        suggestion="Use a single-quoted NAME='value' on this line; "
                        "Compose can print variable names from unquoted $ values",
                    )
                name = match[1]
                if path == root / DEVELOPER_KEYS_FILE and (
                    name.startswith("ALERT_") or name == "REPORT_PREVIEW_PRIVATE_JWK"
                ):
                    raise DevError(
                        f".env.local line {number} must not pass receiver or preview "
                        "credentials to api and jobs",
                        field=DEVELOPER_KEYS_FILE,
                        value=number,
                        suggestion="Remove this entry from .env.local; "
                        "move receiver credentials to "
                        ".metrics_book/state/dev/receiver.env with mode 0600; "
                        "let mb dev up provision preview keys in report_preview.env; "
                        "put public monitoring settings in stack.yml",
                    )
    except OSError:
        raise invalid_file from None


def check_developer_keys(root: Path) -> None:
    check_env_file(root, Path(DEVELOPER_KEYS_FILE), optional=True)


def receiver_files(root: Path) -> tuple[Path, ...]:
    from metrics_book.dev.monitoring import _file

    descriptor = os.open(root.anchor, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for index, part in enumerate((*root.parts[1:], *RECEIVER_ENV_FILE.parts[:-1])):
            child = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor
            )
            os.close(descriptor)
            descriptor = child
            if index >= len(root.parts) - 1:
                info = os.fstat(descriptor)
                if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o022:
                    raise DevError("receiver.env needs owner-controlled directories")
        with os.fdopen(_file(descriptor, RECEIVER_ENV_FILE.name)) as file:
            for line in file:
                entry = line.strip()
                if not entry or entry.startswith("#"):
                    continue
                name, separator, _ = entry.removeprefix("export ").partition("=")
                if not separator or name.strip() not in {
                    "ALERT_SMTP_PASSWORD",
                    "ALERT_SLACK_WEBHOOK_URL",
                    "ALERT_WEBHOOK_URL",
                }:
                    raise DevError("receiver.env may declare only receiver credentials")
        return (root / RECEIVER_ENV_FILE,)
    except FileNotFoundError:
        return ()
    except (OSError, UnicodeError, DevError) as error:
        raise DevError(
            "receiver.env must be an owner-held regular 0600 file without links, "
            "declaring only receiver credentials",
            field=str(RECEIVER_ENV_FILE),
            suggestion="Restore a private receiver.env with only ALERT_SMTP_PASSWORD, "
            "ALERT_SLACK_WEBHOOK_URL and ALERT_WEBHOOK_URL; chmod 600 the file",
        ) from error
    finally:
        os.close(descriptor)


def open_stack(
    workspace: Workspace, images: Images, *, with_monitoring: bool = False
) -> Stack:
    from metrics_book.dev.monitoring import MONITORING_ENV_FILE, PREVIEW_ENV_FILE

    root = workspace.project.root
    check_developer_keys(root)
    for path in (
        PASSWORDS_FILE,
        Path(".metrics_book/state/dev/restore.env"),
        PREVIEW_ENV_FILE,
        *((MONITORING_ENV_FILE, RECEIVER_ENV_FILE) if with_monitoring else ()),
    ):
        check_env_file(root, path, optional=True)
    receiver = receiver_files(root) if with_monitoring else ()
    developer_keys = root / DEVELOPER_KEYS_FILE
    sized = root / SIZING_ENV_FILE
    return Stack(
        root=root,
        identity=derive_dev_identity(root),
        images=images,
        overlay=workspace.stack_files / "dev" / "compose.dev.yml",
        env_files=(
            write_passwords(root),
            write_restore_identity(root),
            *((sized,) if sized.is_file() else ()),
            *((developer_keys,) if developer_keys.is_file() else ()),
            *(
                (root / MONITORING_ENV_FILE,)
                if with_monitoring and (root / MONITORING_ENV_FILE).is_file()
                else ()
            ),
            *receiver,
        ),
        with_monitoring=with_monitoring,
    )


def write_passwords(root: Path) -> Path:
    """Adds a password for each name the file lacks, and returns its path.

    The file is gitignored under .metrics_book/state and readable by its owner
    only. A password already there is kept, since postgres made its role with it
    when the volume was first used.
    """
    path = root / PASSWORDS_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(
        path, os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600
    )
    with os.fdopen(descriptor, "a+") as file:
        os.fchmod(file.fileno(), 0o600)
        file.seek(0)
        present = {line.partition("=")[0] for line in file.read().splitlines()}
        for name in PASSWORD_NAMES:
            if name not in present:
                # The api refuses an AUTH_SECRET of fewer than 32 bytes.
                size = 32 if name == "AUTH_SECRET" else ROLE_PASSWORD_BYTES
                file.write(f"{name}={secrets.token_hex(size)}\n")
    return path


def write_restore_identity(root: Path) -> Path:
    path = root / ".metrics_book/state/dev/restore.env"
    if path.exists():
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        pair = generate_backup_identity()
    except SecretsError as error:
        raise DevError(str(error)) from None
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as file:
        file.write(
            f"BACKUP_AGE_IDENTITY={pair.identity}\n"
            f"BACKUP_AGE_RECIPIENT={pair.recipient}\n"
        )
    return path


def write_sizing(executor: Executor, root: Path) -> Path:
    """Sizes the stack from the Docker host into SIZING_ENV_FILE.

    The host is docker info's: Docker Desktop's VM on a Mac, the machine itself
    on Linux. The budget is half of it, so a laptop keeps the rest, and other
    containers are not subtracted, so parallel test stacks size alike. A Docker
    host below the smallest supported one keeps the floors rather than refusing
    a developer's stack. MB_STACK_MEMORY, MB_JOBS_MEMORY and the other settings
    in the shell or .env.local apply as on a server.
    """
    from metrics_book import sizing

    try:
        host = sizing.docker_host(lambda argv: executor.capture(argv, root))
        settings = sizing.read_settings((root / DEVELOPER_KEYS_FILE,), os.environ)
        warehouse, source = sizing.project_warehouse(root)
        text = sizing.size(
            host,
            settings,
            deployment="dev",
            warehouse=warehouse,
            warehouse_source=source,
        ).env_file()
    except sizing.SizingError as error:
        raise DevError(
            f"{error} (rule: {error.rule})",
            field=error.field,
            suggestion=error.suggestion,
        ) from None
    path = root / SIZING_ENV_FILE
    if not path.is_file() or path.read_text() != text:
        try:
            sizing.write_file(path, text)
        except sizing.SizingError as error:
            raise DevError(str(error), field=error.field) from None
    return path


def require_engine(executor: Executor, cwd: Path) -> None:
    version = executor.capture(
        ["docker", "version", "--format", "{{.Server.Version}}"], cwd
    ).strip()
    if int(version.partition(".")[0]) < ENGINE_MINIMUM:
        raise DevError(
            f"mb dev up needs Docker Engine {ENGINE_MINIMUM} or newer; "
            f"this is Docker Engine {version}"
        )


# Until 0.1, cerbos read its policies from a mount at /policies: an image mount,
# or an anonymous volume before that. compose carries such a mount over to the
# container it recreates, so `up` stops with "invalid reference format" and the
# old cerbos goes on serving the old policies. Removing the old container and
# its anonymous volumes first lets `up` create cerbos afresh.
OLD_POLICY_MOUNT = "/policies"
RETIRE_OLD_CERBOS = ("rm", "--stop", "--force", "--volumes", "cerbos")


def old_cerbos(executor: Executor, cwd: Path, project_name: str) -> bool:
    """Whether the compose project's cerbos container still mounts /policies.

    The new layout covers /policies with a tmpfs, which Docker lists under
    HostConfig.Tmpfs, not Mounts; any mount there is the old layout's.
    """
    found = executor.capture(
        [
            "docker",
            "container",
            "ls",
            "--all",
            "--quiet",
            "--no-trunc",
            "--filter",
            f"label=com.docker.compose.project={project_name}",
            "--filter",
            "label=com.docker.compose.service=cerbos",
        ],
        cwd,
    ).split()
    if not found:
        return False
    mounts = executor.capture(
        ["docker", "container", "inspect", "--format", "{{json .Mounts}}", *found],
        cwd,
    )
    return any(
        mount.get("Destination") == OLD_POLICY_MOUNT and mount.get("Type") != "tmpfs"
        for line in mounts.splitlines()
        if line.strip()
        for mount in json.loads(line) or ()
    )


def retire_old_cerbos(stack: Stack, executor: Executor) -> tuple[str, ...]:
    """Removes the project's cerbos container when it is in the old layout."""
    if not old_cerbos(executor, stack.root, stack.identity.project_name):
        return ()
    executor.run(stack.compose(*RETIRE_OLD_CERBOS), stack.root, stack.environment())
    return ("containers/cerbos",)


def up(
    workspace: Workspace,
    executor: Executor,
    *,
    with_monitoring: bool = False,
    app_origins: tuple[tuple[str, str], ...] = (),
) -> Stack:
    """Builds the images, then starts the stack and waits until it is healthy."""
    root = workspace.project.root
    docker = local_docker_environment(root, executor) if with_monitoring else {}
    if with_monitoring:
        executor = EnvironmentExecutor(executor, docker)
    check_developer_keys(root)
    receiver = receiver_files(root) if with_monitoring else ()
    changed: tuple[str, ...] = ()
    if with_monitoring:
        from metrics_book.dev.monitoring import check_declarations
        from metrics_book.monitoring_config import monitoring_content
        from metrics_book.monitoring_paths import check_bind_directories

        check_declarations(root)
        try:
            monitoring_content(root, verify_rules=False)
            changed = check_bind_directories(root, create_textfiles=True)
        except RefusalError:
            raise
        except ProjectError as error:
            raise DevError(
                str(error),
                field=".metrics_book/stack/monitoring",
                suggestion="Restore the generated monitoring configuration",
            ) from error
    try:
        return _up(
            workspace,
            executor,
            with_monitoring=with_monitoring,
            docker=docker,
            receiver=receiver,
            changed=changed,
            app_origins=app_origins,
        )
    except (DevError, RefusalError) as error:
        error.changed = changed + error.changed
        raise


def _up(
    workspace: Workspace,
    executor: Executor,
    *,
    with_monitoring: bool,
    docker: dict[str, str],
    receiver: tuple[Path, ...],
    changed: tuple[str, ...],
    app_origins: tuple[tuple[str, str], ...],
) -> Stack:
    root = workspace.project.root
    require_engine(executor, root)
    write_sizing(executor, root)
    stack = replace(
        open_stack(workspace, build_images(workspace, executor)),
        app_origins=app_origins,
    )
    retired: tuple[str, ...] = ()
    try:
        retired = retire_old_cerbos(stack, executor)
        executor.run(
            stack.compose("up", "--detach", "--wait", "api"), root, stack.environment()
        )
        if (
            not (root / "access/assignments.yml").exists()
            and not (root / "access/assignments.yml").is_symlink()
        ):
            from metrics_book.dev.access import bootstrap_access

            bootstrap_access(
                stack, executor, docker=docker if with_monitoring else None
            )
        from metrics_book.dev.monitoring import provision_previews

        try:
            stack = replace(
                stack,
                with_previews=provision_previews(
                    stack, executor, docker=docker if with_monitoring else None
                ),
            )
        except DevError as error:
            if with_monitoring:
                raise
            stack = replace(stack, preview_refusal=error)
        if with_monitoring:
            from metrics_book.dev.monitoring import (
                MONITORING_ENV_FILE,
                provision_monitoring,
            )
            from metrics_book.perf.format import format_rules

            provision_monitoring(stack, executor, docker=docker)
            format_rules(root, write=True)
            stack = replace(
                stack,
                with_monitoring=True,
                env_files=(
                    *stack.env_files,
                    root / MONITORING_ENV_FILE,
                    *receiver,
                ),
            )
            # A failed profile start still needs down/logs to address its containers.
            descriptor = os.open(
                root / PROFILE_STATE,
                os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,
                0o600,
            )
            with os.fdopen(descriptor, "w") as file:
                os.fchmod(file.fileno(), 0o600)
                file.write("restarts_only\n")
            executor.run(
                stack.compose("create", "victoriametrics", "gatus"),
                root,
                stack.environment(),
            )
            for service in ("victoriametrics", "gatus"):
                identifier = executor.capture(
                    stack.compose("ps", "--all", "--quiet", service),
                    root,
                    stack.environment(),
                ).strip()
                executor.run(
                    [
                        sys.executable,
                        "-I",
                        str(ASSETS / "stack/monitoring/prepare_store.py"),
                        identifier,
                        service,
                    ],
                    root,
                    {},
                )
        executor.run(
            stack.compose("up", "--detach", "--wait"), root, stack.environment()
        )
        if any(
            schedule.job == "chain" for schedule in workspace.project.stack.schedules
        ):
            request_id = executor.capture(
                stack.compose(
                    "exec",
                    "--no-TTY",
                    "jobs",
                    "mbr",
                    "request",
                    "chain",
                    "--unless-passed-or-running",
                    "--by",
                    "mb dev up",
                ),
                root,
                stack.environment(),
            ).strip()
            stack = replace(stack, sample_data_request_id=request_id or None)
    except (DevError, OSError, ProjectError) as error:
        failure = DevError(
            f"{error}. mb dev logs <service> shows why a service failed.",
            field=error.field if isinstance(error, DevError) else "stack",
            value=error.value if isinstance(error, DevError) else None,
            suggestion=error.suggestion if isinstance(error, DevError) else None,
        )
        failure.changed = retired
        raise failure from error
    return replace(stack, changed=changed + retired)


def down(workspace: Workspace, executor: Executor, *, volumes: bool) -> Stack:
    """Stops the stack and removes its containers, and its volumes with volumes."""
    stack = existing_stack(workspace, executor)
    arguments = ["down", "--remove-orphans", *(["--volumes"] if volumes else [])]
    executor.run(stack.compose(*arguments), stack.root, stack.environment())
    (stack.root / PROFILE_STATE).unlink(missing_ok=True)
    return stack


def logs(workspace: Workspace, executor: Executor, service: str, tail: int) -> str:
    stack = existing_stack(workspace, executor)
    services = yaml.safe_load((stack.root / COMPOSE_FILE).read_text())["services"]
    if warehouse_gateway(workspace.project.stack.warehouse.type):
        services.update(
            yaml.safe_load((stack.root / "compose.warehouse_gateway.yml").read_text())[
                "services"
            ]
        )
    if service not in services:
        raise DevError(
            f"{service} is not a service of {COMPOSE_FILE}; they are "
            f"{', '.join(services)}"
        )
    return executor.capture(
        stack.compose("logs", "--no-color", "--tail", str(tail), service),
        stack.root,
        stack.environment(),
    )


def local_docker_environment(root: Path, executor: Executor) -> dict[str, str]:
    host = os.environ.get("DOCKER_HOST", "")
    endpoints = [("DOCKER_HOST", host)] if host else []
    if not host or os.environ.get("DOCKER_CONTEXT"):
        try:
            endpoint = executor.capture(
                [
                    "docker",
                    "context",
                    "inspect",
                    "--format",
                    "{{.Endpoints.docker.Host}}",
                ],
                root,
                timeout=5,
            ).strip()
        except DevError:
            raise refuse(
                codes.DEV_REMOTE_TARGET,
                "The Docker engine must be verified as local before requesting a run.",
                field="DOCKER_CONTEXT",
                value="unresolved",
                suggestion="Select a local Unix-socket Docker context and retry.",
            ) from None
        endpoints.append(("DOCKER_CONTEXT", endpoint))
    for field, endpoint in endpoints:
        if not endpoint.startswith("unix:///"):
            scheme = re.match(r"^([a-z][a-z0-9+.-]*)://", endpoint)
            raise refuse(
                codes.DEV_REMOTE_TARGET,
                "Development runs require a local Unix-socket Docker engine.",
                field=field,
                value=scheme[1]
                if scheme and scheme[1] in {"ssh", "tcp", "unix", "npipe", "fd"}
                else "unresolved",
                suggestion="Unset remote overrides; select a local Docker context.",
            )
    return {"DOCKER_HOST": endpoints[-1][1], "DOCKER_CONTEXT": ""}


def run_job(
    workspace: Workspace,
    executor: Executor,
    pipeline: str,
    *,
    wait: bool,
    dry_run: bool,
    timeout: int,
    arguments: Mapping[str, object] | None = None,
    request_id: str | None = None,
) -> dict[str, object]:
    """Request one job on the local stack; arguments go to the job as JSON.

    mbr request takes arguments for kit_preview alone (mb kit preview). With
    request_id it requests nothing and waits for that request's run instead,
    as `mb kit preview --request` does after a wait ran out.
    """
    docker = local_docker_environment(workspace.project.root, executor)
    started = existing_stack(workspace, executor)
    environment = {**started.environment(), **docker}

    def capture(
        *arguments: str,
        timeout: float = 30,
        stdin: str | None = None,
        refusals: Sequence[Refusal] = (),
    ) -> str:
        try:
            return executor.capture(
                started.compose(*arguments),
                started.root,
                environment,
                timeout=timeout,
                stdin=stdin,
                refusals=refusals,
            ).strip()
        except CaptureTimeoutError:
            raise
        except DevError:
            raise refuse(
                codes.DEV_REFUSED,
                "The local Docker command failed.",
                field="stack",
                value="unavailable",
                suggestion="Read `mb dev logs jobs`; inspect requests before retrying.",
            ) from None

    running = capture("ps", "--status", "running", "--services").splitlines()
    if not {"postgres", "jobs", "api"} <= set(running):
        raise refuse(
            codes.DEV_STACK_STOPPED,
            "Postgres, jobs and api must be running in this local dev stack.",
            field="stack",
            value="stopped",
            suggestion="Start it with `mb dev up`.",
        )
    available = json.loads(capture("exec", "-T", "jobs", "mbr", "jobs", "--json"))
    if pipeline not in {row["job"] for row in available}:
        raise refuse(
            codes.DEV_PIPELINE_UNKNOWN,
            "The requested pipeline must name a runner job.",
            field="pipeline",
            value=pipeline,
            suggestion="Use `mb dev run chain --wait --json`.",
        )
    result: dict[str, object] = {
        "pipeline": pipeline,
        "outcome": "would_run" if dry_run else "queued",
        "run_id": None,
        "request_id": None,
        "rows": None,
        "duration_ms": None,
        "failed_step": None,
    }
    if dry_run:
        return result
    if request_id is not None:
        try:
            request_id = str(UUID(request_id))
        except ValueError:
            raise refuse(
                codes.DEV_REQUEST_ID_INVALID,
                "A request to wait for is one UUID.",
                field="request_id",
                value=request_id[:64],
                suggestion="Use the request_id a refusal or `mb dev run --json` gave.",
            ) from None
    else:
        request_id = _requested(capture, pipeline, arguments)
    result["request_id"] = request_id
    if not wait:
        return result
    return _waited(capture, request_id, result, timeout)


def _requested(
    capture: Callable[..., str],
    pipeline: str,
    arguments: Mapping[str, object] | None,
) -> str:
    try:
        return str(
            UUID(
                json.loads(
                    capture(
                        "exec",
                        "-T",
                        "jobs",
                        "mbr",
                        "request",
                        pipeline,
                        "--by",
                        "mb dev",
                        *(
                            ("--args", json.dumps(dict(arguments)))
                            if arguments is not None
                            else ()
                        ),
                        "--json",
                        refusals=(CHAIN_PENDING,),
                    )
                )["request_id"]
            )
        )
    except RefusalError as error:
        if error.refusals == [CHAIN_PENDING]:
            raise RefusalError([CHAIN_RUNNING]) from None
        raise
    except (ValueError, KeyError, TypeError):
        raise refuse(
            codes.DEV_REQUEST_ID_INVALID,
            "mbr request must return one UUID.",
            field="request_id",
            value="invalid",
            suggestion="Check `mb dev logs jobs` before retrying; a request may exist.",
        ) from None


def _waited(
    capture: Callable[..., str],
    request_id: str,
    result: dict[str, object],
    timeout: int,
) -> dict[str, object]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            values = json.loads(
                capture(
                    "exec",
                    "-T",
                    "api",
                    "node",
                    "--input-type=module",
                    "-",
                    request_id,
                    stdin="""
import pg from 'pg';
const client = new pg.Client({connectionString: process.env.DATABASE_URL});
try {
    await client.connect();
    const { rows } = await client.query({
        text: `select coalesce(run.id::text,'') as run_id,
            coalesce(run.status,'queued') as outcome,
            coalesce((select sum(rows) from run_step where run_id=run.id),0) as rows,
            coalesce((extract(epoch from
                coalesce(run.finished_at,clock_timestamp())-run.started_at)*1000)::bigint,0)
                as duration_ms,
            coalesce((select name from run_step where run_id=run.id and status='failed'
                and name<>'lake_raw_copy' order by id desc limit 1),'') as failed_step,
            coalesce((select detail->>'code' from run_step where run_id=run.id
                and status='failed' and name<>'lake_raw_copy'
                order by id desc limit 1),'') as failed_code
            from job_request request left join run on run.id=request.run_id
            where request.id=$1::uuid`,
        values: [process.argv[2]],
    });
    console.log(JSON.stringify(rows[0] ?? null));
} finally { await client.end(); }
""",
                    timeout=max(0.001, deadline - time.monotonic()),
                )
            )
        except CaptureTimeoutError:
            break
        except RefusalError as error:
            error.details.update(result)
            raise
        except json.JSONDecodeError:
            values = None
        if (
            not isinstance(values, dict)
            or not {
                "run_id",
                "outcome",
                "rows",
                "duration_ms",
                "failed_step",
            }
            <= values.keys()
            or not isinstance(values["outcome"], str)
        ):
            raise _invalid_run_status(result)
        try:
            rows = int(values["rows"])
            duration_ms = int(values["duration_ms"])
        except (TypeError, ValueError):
            raise _invalid_run_status(result) from None
        result.update(
            run_id=values["run_id"] or None,
            outcome=values["outcome"],
            rows=rows,
            duration_ms=duration_ms,
            failed_step=values["failed_step"] or None,
        )
        if values["outcome"] in {"passed", "failed", "skipped"}:
            if values["outcome"] != "passed":
                # The failed step's own code, for a caller that names it.
                code = values.get("failed_code")
                failed_code = code if isinstance(code, str) and code else None
                raise RefusalError(
                    [
                        Refusal(
                            codes.DEV_RUN_FAILED,
                            "outcome",
                            values["outcome"],
                            f"Pipeline ended {values['outcome']} at "
                            f"{values['failed_step'] or 'an unrecorded step'}.",
                            "Read the failed step with `mb dev logs jobs`.",
                        )
                    ],
                    details={**result, "failed_code": failed_code},
                )
            return result
        time.sleep(min(1, max(0, deadline - time.monotonic())))
    raise RefusalError(
        [
            Refusal(
                codes.DEV_RUN_PENDING,
                "timeout",
                timeout,
                "Waiting ended; the requested run is still queued or running.",
                "Check progress with `mb dev logs jobs --json`; the run continues.",
            )
        ],
        details=result,
    )


def _invalid_run_status(result: dict[str, object]) -> RefusalError:
    return RefusalError(
        [
            Refusal(
                codes.DEV_RUN_STATUS_INVALID,
                "run_status",
                "invalid",
                "The local status poll must return one JSON object.",
                "Check `mb dev logs jobs --json` for the requested run.",
            )
        ],
        details=result,
    )


def jobs_copier(
    workspace: Workspace, executor: Executor
) -> Callable[[str, int], bytes]:
    """Reads one path of the local stack's jobs container as the tar stream
    `docker compose cp <path> -` writes to stdout, so Docker creates nothing
    on this host. A link at the path's end arrives as a link, never followed.
    Raises DevError when it cannot, or as soon as the stream is longer than a
    file of `most` bytes and tar's own blocks."""
    docker = local_docker_environment(workspace.project.root, executor)
    started = existing_stack(workspace, executor)
    environment = {**started.environment(), **docker}

    def copy(source: str, most: int) -> bytes:
        return executor.capture_bytes(
            started.compose("cp", f"jobs:{source}", "-"),
            started.root,
            environment,
            most=most + ARCHIVE_OVERHEAD,
            timeout=60,
        )

    return copy


def existing_stack(workspace: Workspace, executor: Executor) -> Stack:
    """The stack of the project's current commit, for commands that build nothing.

    Compose reads the image variables of every service even to stop or read
    them, and they are named after the commit.
    """
    project = workspace.project
    commit = git_commit(executor, project.root)
    return open_stack(
        workspace,
        project_images(project.stack.name, commit),
        with_monitoring=(project.root / PROFILE_STATE).is_file(),
    )
