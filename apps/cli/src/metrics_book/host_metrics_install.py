"""Install wheel-owned collectors before granting the host's Docker authority.

This runs as root, so nothing it trusts may be writable by anyone else: the code it
copies, the commands it runs and every directory on the way to what it writes.
"""

import contextlib
import errno
import os
import platform
import re
import signal
import stat
import sys
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import NoReturn

from metrics_book import __version__, sizing
from metrics_book.assets import ASSETS
from metrics_book.dev import DevError
from metrics_book.dev.process import Executor
from metrics_book.monitoring_assets import MONITORING_ASSETS
from metrics_book.monitoring_paths import COMPOSE_PROJECT, validate_path
from metrics_book.output import codes
from metrics_book.output.dry_run import compare
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import STACK_FILE, ProjectError
from metrics_book.upgrade.files import interruptions

ACCOUNT = "metrics-book-monitor"
PACKAGE = ASSETS.parent
SOURCE = ASSETS / "stack/monitoring"
CHILD_PATH = "/usr/sbin:/usr/bin:/sbin:/bin"
SYSTEM_FOLDERS = ("usr/sbin", "usr/bin", "sbin", "bin")
COMMANDS = ("systemctl", "docker", "getent", "id", "useradd", "userdel")
CHECKS = {
    "systemctl": ("systemctl", "--version"),
    "docker": ("docker", "--version"),
    "docker group": ("getent", "group", "docker"),
}
USERADD = (
    "useradd",
    "--system",
    "--no-create-home",
    "--shell",
    "/usr/sbin/nologin",
    ACCOUNT,
)
RELOAD = ("systemctl", "daemon-reload")
PROJECT_MARKERS = (STACK_FILE, ".metrics_book", ".git")
FOLDER = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
ROOT = (0, 0)
NOBODY = (-1, -1)
MAX_LINKS = 40
RUN_MB = "sudo /opt/metrics-book/bin/mb host-metrics"
INSTALL_MB = (
    "sudo env UV_TOOL_DIR=/opt/metrics-book/mb-tool "
    "UV_TOOL_BIN_DIR=/opt/metrics-book/bin "
    f"uv tool install metrics-book=={__version__}"
)


@dataclass(frozen=True)
class HostPaths:
    root: Path = Path("/")

    @property
    def collector(self) -> Path:
        return self.root / "opt/metrics-book/host-metrics"

    def textfiles(self, project: str) -> Path:
        return self.root / "var/lib/metrics-book/textfiles" / project

    def service(self, project: str) -> Path:
        return (
            self.root
            / f"etc/systemd/system/metrics-book-host-metrics-{project}.service"
        )

    def timer(self, project: str) -> Path:
        return self.service(project).with_suffix(".timer")


@dataclass(frozen=True)
class InstallOutcome:
    files: dict[str, bytes]
    commands: tuple[tuple[str, ...], ...]
    on_failure: tuple[tuple[str, ...], ...]
    paths: tuple[dict[str, str], ...]
    changed: tuple[str, ...]
    diff: str


@dataclass(frozen=True)
class RemoveOutcome:
    changed: tuple[str, ...]
    left: tuple[str, ...]
    commands: tuple[tuple[str, ...], ...]
    diff: str


def _replace(shipped: str, replacements: dict[str, str]) -> str:
    lines = shipped.splitlines()
    for old, new in replacements.items():
        if lines.count(old) != 1:
            raise ValueError(f"shipped unit must contain exactly one {old}")
        lines[lines.index(old)] = new
    return "\n".join(lines) + "\n"


def render_service(
    shipped: str, project: str, textfiles: Path, sized_file: Path | None = None
) -> str:
    old, new = "/opt/metrics-book/stack/monitoring", "/opt/metrics-book/host-metrics"
    start = "ExecStart=/usr/bin/python3 -I -S"
    environment = "Environment=NODE_TEXTFILE_DIRECTORY"
    pattern = "LoadCredential=kernel.core_pattern:/proc/sys/kernel/core_pattern"
    # systemd reads the sized file as root before the sandbox starts; the
    # collector reads only its header lines, to report what the stack was
    # sized from beside the host it runs on.
    sized = {pattern: f"{pattern}\nLoadCredential=sizing.env:{sized_file}"}
    return _replace(
        shipped,
        {
            **(sized if sized_file is not None else {}),
            f"WorkingDirectory={old}": f"WorkingDirectory={new}",
            f"{environment}=./textfiles": f"{environment}={textfiles}",
            f"{start} {old}/host_metrics.py --project metrics_book": (
                f"{start} {new}/host_metrics.py --project {project}"
            ),
            f"ReadWritePaths={old}/textfiles": f"ReadWritePaths={textfiles}",
        },
    )


def render_timer(shipped: str, project: str) -> str:
    return _replace(
        shipped,
        {
            "Unit=host_metrics.service": (
                f"Unit=metrics-book-host-metrics-{project}.service"
            )
        },
    )


def _disable(timer: Path) -> tuple[str, ...]:
    return ("systemctl", "disable", "--now", timer.name)


def _is_enabled(timer: Path) -> tuple[str, ...]:
    return ("systemctl", "is-enabled", "--quiet", timer.name)


def _project(project: str) -> None:
    if not COMPOSE_PROJECT.fullmatch(project):
        raise refuse(
            codes.HOST_METRICS_PROJECT_INVALID,
            "Use a lowercase project name matching ^[a-z][a-z0-9_-]{0,39}$",
            field="--project-name",
            value=project,
            suggestion="Use the compose project name, such as acme",
        )


def _textfiles(paths: HostPaths, project: str, textfiles: Path) -> None:
    fixed = paths.textfiles(project)
    if textfiles != fixed:
        raise refuse(
            codes.HOST_METRICS_PATH_INVALID,
            "The textfile directory is this project's, under the one root-owned root",
            field="--textfiles",
            value=str(textfiles),
            suggestion=f"Use --textfiles {fixed}",
        )


SIZED_FILE = re.compile(r"/[A-Za-z0-9._/-]{1,250}\.sizing\.env")


# The collector reads only a file sized from the host Docker reports (its own
# SIZED_FROM, stack/monitoring/host_metrics.py): a file sized by hand with
# --host-memory says nothing about this host.
SIZED_FROM_DOCKER = re.compile(
    r"^# Sized from [0-9]{1,9} MiB and [0-9]{1,5} CPUs \(docker info\) ",
    re.MULTILINE,
)


def _untrusted_folder(
    sized_file: Path, owner: int = 0, through: Path = Path("/")
) -> Path | None:
    """The first folder on the way to the file that another user could swap or
    redirect: one that is not a directory (lstat does not follow a symlink, so
    a symlink is refused by that same check), not owned by `owner` (root) or
    writable by its group or others. Folders are read from the file up to
    `through`."""
    for folder in sized_file.parents:
        status = folder.lstat()
        if (
            not stat.S_ISDIR(status.st_mode)
            or status.st_uid != owner
            or status.st_mode & 0o022
        ):
            return folder
        if folder == through:
            break
    return None


def _sized_file(
    sized_file: Path,
    *,
    dry_run: bool,
    owner: int = 0,
    through: Path = Path("/"),
) -> None:
    """The sized file systemd hands the collector: an absolute path of plain
    characters, written by mb sizing apply from the host Docker reports, owned
    by root and writable by no one else, in folders that are root's alone and
    no symlinks, so no other user decides what the collector reads."""
    text = str(sized_file)
    refusal = refuse(
        codes.HOST_METRICS_PATH_INVALID,
        "The sized file is an absolute path ending in .sizing.env, of letters, "
        "digits, dots, dashes and slashes, written by mb sizing apply without "
        "--host-memory, owned by root and writable by root alone, in folders "
        "that are root's alone and no symlinks",
        field="--sized-file",
        value=text,
        suggestion=(
            "Run mb sizing apply --to /etc/metrics-book/<project>.sizing.env as "
            "root, then pass that path"
        ),
    )
    if not SIZED_FILE.fullmatch(text) or ".." in sized_file.parts:
        raise refusal
    if dry_run:
        return
    try:
        status = sized_file.lstat()
        content = sizing.read_sized_file(sized_file)
        folder = _untrusted_folder(sized_file, owner, through)
    except (OSError, sizing.SizingError):
        raise refusal from None
    if (
        content is None
        or SIZED_FROM_DOCKER.search(content) is None
        or folder is not None
        or not stat.S_ISREG(status.st_mode)
        or status.st_uid != owner
        or status.st_mode & 0o022
    ):
        raise refusal


def _host(euid: Callable[[], int], system: Callable[[], str], run_as_root: str) -> None:
    if (name := system()) != "Linux":
        raise refuse(
            codes.HOST_METRICS_NOT_LINUX,
            "The host must run Linux",
            field="system",
            value=name,
            suggestion=f"Run this on the Linux VM: {run_as_root}",
        )
    if (uid := euid()) != 0:
        raise refuse(
            codes.HOST_METRICS_NOT_ROOT,
            "A person must run this as root",
            field="euid",
            value=uid,
            suggestion=run_as_root,
        )


def _open_to_others(paths: HostPaths, path: Path, info: os.stat_result) -> bool:
    if not path.is_relative_to(paths.root):
        return False  # Only a test's temporary root has anything above it.
    if stat.S_ISLNK(info.st_mode):
        return info.st_uid != 0
    return info.st_uid != 0 or bool(info.st_mode & 0o022)


def _unsafe(paths: HostPaths, start: Path) -> Path | None:
    """The first step towards start, following each link as the kernel would, that
    is missing or not root's alone. Everything from the top is checked: control of
    any directory on the way is control of what is below it."""
    current, links = Path("/"), 0
    if _open_to_others(paths, current, os.lstat(current)):
        return current
    pending = list(reversed(Path(os.path.abspath(start)).parts[1:]))
    while pending:
        part = pending.pop()
        if part == "..":
            current = current.parent
            continue
        candidate = current / part
        try:
            info = os.lstat(candidate)
        except (FileNotFoundError, NotADirectoryError):
            return candidate
        if _open_to_others(paths, candidate, info):
            return candidate
        if not stat.S_ISLNK(info.st_mode):
            current = candidate
            continue
        links += 1
        if links > MAX_LINKS:
            return candidate
        target = Path(os.readlink(candidate))
        if target.is_absolute():
            current = Path("/")
        pending.extend(reversed(target.parts[1 if target.is_absolute() else 0 :]))
    return None


def _unsafe_tree(paths: HostPaths, top: Path) -> Path | None:
    """Anything under top is imported or copied by root, so all of it must be safe."""
    if (found := _unsafe(paths, top)) or not top.is_relative_to(paths.root):
        return found
    for folder, names, files in os.walk(top):
        for name in (*names, *files):
            path = Path(folder, name)
            info = os.lstat(path)
            if _open_to_others(paths, path, info):
                return path
            if stat.S_ISLNK(info.st_mode) and (found := _unsafe(paths, path)):
                return found
    return None


def _source(paths: HostPaths, project: str) -> None:
    """Root is about to copy this package's files: a user-owned mb hands them over."""
    found = (
        _unsafe_tree(paths, PACKAGE)
        or _unsafe_tree(paths, Path(sys.prefix))
        or _unsafe(paths, Path(sys.executable))
        or _unsafe(paths, Path(sys.base_prefix))
    )
    if found:
        raise refuse(
            codes.HOST_METRICS_PATH_INVALID,
            "mb, its Python and every parent up to / must be root-owned with no "
            "group or other write",
            field="mb",
            value=str(found),
            suggestion=(
                f"{INSTALL_MB}, then {RUN_MB} install --project-name {project} "
                f"--textfiles {HostPaths().textfiles(project)}"
            ),
        )


def _prerequisite(name: str, value: str) -> RefusalError:
    return refuse(
        codes.HOST_METRICS_SYSTEMD_FAILED,
        "A root command must exist as a root-owned file in a system directory",
        field=name,
        value=value,
        suggestion=f"Install {name} from the distribution's packages and retry",
    )


def _interpreter(paths: HostPaths) -> None:
    python = paths.root / "usr/bin/python3"
    if (
        (found := _unsafe(paths, python))
        or not python.is_file()
        or not os.access(python, os.X_OK)
    ):
        raise _prerequisite("/usr/bin/python3", str(found or python))


def _locate(paths: HostPaths, name: str) -> str:
    for folder in SYSTEM_FOLDERS:
        candidate = paths.root / folder / name
        if os.path.lexists(candidate):
            found = _unsafe(paths, candidate)
            if found or not candidate.is_file() or not os.access(candidate, os.X_OK):
                raise _prerequisite(name, str(found or candidate))
            return str(candidate)
    raise _prerequisite(name, "missing")


@dataclass(frozen=True)
class _Tools:
    paths: HostPaths
    executor: Executor
    located: Mapping[str, str]

    def capture(self, command: tuple[str, ...]) -> str:
        return self.executor.capture(
            [self.located[command[0]], *command[1:]],
            self.paths.root,
            {"PATH": CHILD_PATH},
        )

    def run(self, command: tuple[str, ...], *, field: str = "", unit: str = "") -> str:
        try:
            return self.capture(command)
        except DevError as error:
            failure = refuse(
                codes.HOST_METRICS_SYSTEMD_FAILED,
                str(error),
                field=field or unit or command[0],
                value=unit or command[0],
                suggestion="Inspect the host prerequisite or systemctl status, retry",
            )
            if unit:
                try:
                    status = self.capture(("systemctl", "status", "--no-pager", unit))
                except DevError as status_error:
                    status = status_error.output or str(status_error)
                failure.details["details"] = {"status": status}
            raise failure from error


def _succeeds(tools: _Tools, command: tuple[str, ...]) -> bool:
    try:
        tools.capture(command)
    except DevError:
        return False
    return True


class _Undo:
    """What this run added, undone newest first, and the descriptors that reach it.

    A signal only stops the run here, right after a step is recorded, so nothing is
    ever added without its undo and the undo itself is never interrupted.
    """

    def __init__(self, received: list[int]) -> None:
        self.steps: list[tuple[str, Callable[[], object]]] = []
        self.held: list[int] = []
        self.received = received

    def checkpoint(self) -> None:
        if self.received:
            raise InterruptedError(errno.EINTR, "a signal stopped the install")

    def add(self, label: str, step: Callable[[], object]) -> None:
        self.steps.append((label, step))
        self.checkpoint()

    def run(self) -> list[str]:
        left: list[str] = []
        for label, step in reversed(self.steps):
            try:
                step()
            except (OSError, RefusalError) as error:
                left.append(f"{label}: {error}")
        return left


def _close(held: list[int]) -> None:
    for descriptor in held:
        os.close(descriptor)


def _remove_folder(name: str, parent: int) -> None:
    """Only for a folder this run made, so whatever is in it came from this run."""
    inner = os.open(name, FOLDER, dir_fd=parent)
    try:
        for entry in os.listdir(inner):
            os.unlink(entry, dir_fd=inner)
    finally:
        os.close(inner)
    os.rmdir(name, dir_fd=parent)


def _walk(
    paths: HostPaths,
    target: Path,
    *,
    held: list[int],
    undo: _Undo | None = None,
    leaf: tuple[int, int] = ROOT,
) -> int:
    """Opens target one folder at a time with no link followed. An existing folder is
    checked and never changed; only a folder this run made gets an owner and a mode.
    Without undo nothing is made, and a missing folder raises FileNotFoundError."""
    folder = os.open(paths.root, os.O_RDONLY | os.O_DIRECTORY)
    held.append(folder)
    parts = target.relative_to(paths.root).parts
    for index, part in enumerate(parts):
        path = paths.root.joinpath(*parts[: index + 1])
        owner = leaf if index == len(parts) - 1 else ROOT
        made = False
        try:
            inner = os.open(part, FOLDER, dir_fd=folder)
        except FileNotFoundError:
            if undo is None:
                raise
            os.mkdir(part, 0o755, dir_fd=folder)
            undo.add(str(path), partial(_remove_folder, part, folder))
            inner, made = os.open(part, FOLDER, dir_fd=folder), True
        except OSError as error:
            if error.errno not in {errno.ELOOP, errno.ENOTDIR}:
                raise
            raise _bad_folder(path, "a link or a file") from error
        held.append(inner)
        if made:
            os.fchown(inner, *owner)
            os.fchmod(inner, 0o755)
        info = os.fstat(inner)
        mode = stat.S_IMODE(info.st_mode)
        if info.st_uid != owner[0] or mode != 0o755:
            raise _bad_folder(path, f"uid {info.st_uid} mode {mode:04o}")
        folder = inner
    return folder


def _bad_folder(path: Path, value: str) -> RefusalError:
    return refuse(
        codes.HOST_METRICS_PATH_INVALID,
        "mb never changes a directory that exists. Each must be a real directory "
        "owned as listed by --dry-run, with no group or other write",
        field=str(path),
        value=value,
        suggestion=f"Correct or remove {path} yourself, then retry",
    )


def _units_folder(paths: HostPaths, project: str, held: list[int]) -> int:
    target = paths.service(project).parent
    try:
        return _walk(paths, target, held=held)
    except FileNotFoundError as error:
        raise _prerequisite("/etc/systemd/system", "missing") from error


def _stage(folder: int, content: bytes, mode: int = 0o644) -> str:
    temporary = f".mb-install-{uuid.uuid4().hex}"
    descriptor = os.open(
        temporary,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600,
        dir_fd=folder,
    )
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(content)
            output.flush()
            os.fchown(output.fileno(), *ROOT)
            os.fchmod(output.fileno(), mode)
            os.fsync(output.fileno())
    except BaseException:
        _unlink(folder, temporary)
        raise
    return temporary


def _previous(folder: int, name: str) -> tuple[bytes, int] | None:
    try:
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=folder)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as existing:
        info = os.fstat(existing.fileno())
        if info.st_uid != 0:
            raise refuse(
                codes.HOST_METRICS_PATH_INVALID,
                "Existing installed files must be root-owned before replacement",
                field=name,
                value=info.st_uid,
                suggestion=(
                    f"Inspect {name} in the fixed install directory as root, "
                    "then remove it and retry"
                ),
            )
        return existing.read(), stat.S_IMODE(info.st_mode) & 0o777


def _unlink(folder: int, name: str) -> None:
    with contextlib.suppress(FileNotFoundError):
        os.unlink(name, dir_fd=folder)


def _restore(folder: int, name: str, previous: tuple[bytes, int] | None) -> None:
    if previous is None:
        _unlink(folder, name)
    else:
        os.replace(
            _stage(folder, *previous), name, src_dir_fd=folder, dst_dir_fd=folder
        )


def _collector_names() -> tuple[str, ...]:
    listed = MONITORING_ASSETS["assets/stack/monitoring"]
    prove = ("prove_host_unit.py", "prove_host_usage.py")
    return (
        "host_metrics.py",
        "prepare_store.py",
        *(name for name in prove if name in listed or (SOURCE / name).exists()),
    )


def _relative(paths: HostPaths, path: Path) -> str:
    return str(path.relative_to(paths.root))


def _installed(paths: HostPaths, names: tuple[str, ...]) -> dict[str, bytes]:
    return {
        name: (paths.root / name).read_bytes()
        for name in names
        if (paths.root / name).is_file() and not (paths.root / name).is_symlink()
    }


def _plan(
    paths: HostPaths, project: str, files: Mapping[str, bytes]
) -> tuple[dict[str, str], ...]:
    textfiles = paths.textfiles(project)
    return tuple(
        {"path": f"/{_relative(paths, path)}", "owner": owner, "mode": mode}
        for path, owner, mode in (
            (paths.root / "opt", "root", "0755"),
            (paths.collector.parent, "root", "0755"),
            (paths.collector, "root", "0755"),
            (paths.root / "var", "root", "0755"),
            (paths.root / "var/lib", "root", "0755"),
            (textfiles.parent.parent, "root", "0755"),
            (textfiles.parent, "root", "0755"),
            (textfiles, ACCOUNT, "0755"),
            (paths.root / "etc", "root", "0755"),
            (paths.root / "etc/systemd", "root", "0755"),
            (paths.service(project).parent, "root", "0755"),
            *((paths.root / name, "root", "0644") for name in files),
        )
    )


def _account(tools: _Tools) -> tuple[int, int] | None:
    try:
        uid = int(tools.capture(("id", "-u", ACCOUNT)))
        gid = int(tools.capture(("id", "-g", ACCOUNT)))
    except DevError:
        return None
    if uid == 0:
        raise refuse(
            codes.HOST_METRICS_SYSTEMD_FAILED,
            "The monitor account must not be root",
            field=ACCOUNT,
            value=uid,
            suggestion=f"Remove the {ACCOUNT} account and retry",
        )
    return uid, gid


def _regular(paths: HostPaths, path: Path) -> None:
    try:
        validate_path(paths.root, path, directory=False)
    except ProjectError as error:
        raise _bad_folder(path, str(error)) from error


def _preflight(
    paths: HostPaths,
    project: str,
    files: Mapping[str, bytes],
    account: tuple[int, int] | None,
) -> None:
    """Check destinations before changes. File ownership is checked through open
    descriptors during staging, after the monitor account may have been created.
    """
    textfiles = paths.textfiles(project)
    for folder in (textfiles, *textfiles.parents):
        if folder.is_relative_to(paths.root) and any(
            os.path.lexists(folder / marker) for marker in PROJECT_MARKERS
        ):
            raise refuse(
                codes.HOST_METRICS_PATH_INVALID,
                "The textfile directory must not sit inside a project or checkout",
                field="--textfiles",
                value=str(folder),
                suggestion=f"Move the project out of {folder}, then retry",
            )
    held: list[int] = []
    try:
        with contextlib.suppress(FileNotFoundError):
            _walk(paths, paths.collector, held=held)
        with contextlib.suppress(FileNotFoundError):
            _walk(paths, textfiles, held=held, leaf=account or NOBODY)
        _units_folder(paths, project, held)
    finally:
        _close(held)
    for name in files:
        _regular(paths, paths.root / name)


def _apply(
    tools: _Tools,
    project: str,
    files: Mapping[str, bytes],
    account: tuple[int, int] | None,
    undo: _Undo,
) -> None:
    """Prepares everything, then installs the files, then enables: the order that
    leaves least to undo when something fails."""
    paths = tools.paths
    service, timer = paths.service(project), paths.timer(project)
    enabled = _succeeds(tools, _is_enabled(timer))
    active = _succeeds(tools, ("systemctl", "is-active", "--quiet", timer.name))
    if account is None:
        tools.run(USERADD)
        undo.add(ACCOUNT, partial(tools.run, ("userdel", ACCOUNT)))
        account = _account(tools)
        if account is None:
            raise _prerequisite(ACCOUNT, "useradd left no account")
    collector = _walk(paths, paths.collector, held=undo.held, undo=undo)
    _walk(
        paths,
        paths.textfiles(project),
        held=undo.held,
        undo=undo,
        leaf=account,
    )
    units = _units_folder(paths, project, undo.held)
    for folder in (collector, units):
        for name in os.listdir(folder):
            if name.startswith(".mb-install-"):
                _unlink(folder, name)
    staged: list[tuple[int, str, str, tuple[bytes, int] | None]] = []
    for relative, content in files.items():
        folder = units if relative.startswith("etc/") else collector
        name = Path(relative).name
        previous = _previous(folder, name)
        temporary = _stage(folder, content)
        undo.add(temporary, partial(_unlink, folder, temporary))
        staged.append((folder, name, temporary, previous))
    undo.add("daemon-reload", partial(tools.run, RELOAD))
    for folder, name, temporary, previous in staged:
        undo.add(name, partial(_restore, folder, name, previous))
        os.replace(temporary, name, src_dir_fd=folder, dst_dir_fd=folder)
    tools.run(RELOAD, unit=service.name)
    if not enabled:
        disable = ("systemctl", "disable", timer.name) if active else _disable(timer)
        undo.add(timer.name, partial(tools.run, disable))
    tools.run(("systemctl", "enable", "--now", timer.name), unit=timer.name)
    tools.run(("systemctl", "start", service.name), unit=service.name)
    undo.checkpoint()


def _rolled_back(error: BaseException, undo: _Undo) -> NoReturn:
    """Undoes this run, then raises what the operator must read."""
    left = undo.run()
    if isinstance(error, RefusalError):
        inner = error.details.get("details")
        error.details["details"] = {
            **(inner if isinstance(inner, dict) else {}),
            "left": left,
        }
        raise error
    if not (undo.received or left):
        raise error
    state = (
        "this run's changes were removed except details.left"
        if left
        else "everything this run added was removed"
    )
    failure = refuse(
        codes.HOST_METRICS_SYSTEMD_FAILED,
        f"{error}; {state}",
        field="signal" if undo.received else "install",
        value=", ".join(signal.Signals(number).name for number in undo.received)
        or str(error),
        suggestion="Inspect details.left if any, then run the same install again",
    )
    failure.details["details"] = {"left": left}
    raise failure from error


def install(
    project: str,
    textfiles: Path,
    *,
    paths: HostPaths,
    executor: Executor,
    euid: Callable[[], int] = os.geteuid,
    system: Callable[[], str] = platform.system,
    dry_run: bool = False,
    sized_file: Path | None = None,
) -> InstallOutcome:
    _project(project)
    _textfiles(paths, project, textfiles)
    if sized_file is not None:
        _sized_file(sized_file, dry_run=dry_run)
    if not dry_run:
        _host(
            euid,
            system,
            f"{RUN_MB} install --project-name {project} --textfiles {textfiles}",
        )
        _source(paths, project)
    service, timer = paths.service(project), paths.timer(project)
    files = {
        _relative(paths, paths.collector / name): (SOURCE / name).read_bytes()
        for name in _collector_names()
    }
    files[_relative(paths, service)] = render_service(
        (SOURCE / "host_metrics.service").read_text(), project, textfiles, sized_file
    ).encode()
    files[_relative(paths, timer)] = render_timer(
        (SOURCE / "host_metrics.timer").read_text(), project
    ).encode()
    changed, diff = compare(_installed(paths, tuple(files)), files)
    outcome = InstallOutcome(
        files,
        (
            *CHECKS.values(),
            ("id", "-u", ACCOUNT),
            ("id", "-g", ACCOUNT),
            _is_enabled(timer),
            ("systemctl", "is-active", "--quiet", timer.name),
            USERADD,
            RELOAD,
            ("systemctl", "enable", "--now", timer.name),
            ("systemctl", "start", service.name),
        ),
        (
            ("systemctl", "status", "--no-pager", service.name),
            _disable(timer),
            RELOAD,
            ("userdel", ACCOUNT),
        ),
        _plan(paths, project, files),
        changed,
        diff,
    )
    if dry_run:
        return outcome
    _interpreter(paths)
    tools = _Tools(paths, executor, {name: _locate(paths, name) for name in COMMANDS})
    account = _account(tools)
    _preflight(paths, project, files, account)
    for name, command in CHECKS.items():
        tools.run(command, field=name)
    with interruptions(deferred=True) as received:
        undo = _Undo(received)
        try:
            _apply(tools, project, files, account, undo)
        except BaseException as error:
            _rolled_back(error, undo)
        finally:
            _close(undo.held)
    return outcome


def remove(
    project: str,
    *,
    paths: HostPaths,
    executor: Executor,
    euid: Callable[[], int] = os.geteuid,
    system: Callable[[], str] = platform.system,
    dry_run: bool = False,
) -> RemoveOutcome:
    _project(project)
    if not dry_run:
        _host(euid, system, f"{RUN_MB} remove --project-name {project}")
        _source(paths, project)
    service, timer = paths.service(project), paths.timer(project)
    names = (_relative(paths, service), _relative(paths, timer))
    changed, diff = compare(_installed(paths, names), {})
    outcome = RemoveOutcome(
        changed,
        (
            "/opt/metrics-book/host-metrics",
            ACCOUNT,
            str(HostPaths().textfiles(project)),
        ),
        (_disable(timer), RELOAD),
        diff,
    )
    if dry_run:
        return outcome
    tools = _Tools(paths, executor, {"systemctl": _locate(paths, "systemctl")})
    held: list[int] = []
    try:
        folder = _units_folder(paths, project, held)
        try:
            tools.run(_disable(timer), unit=timer.name)
        except RefusalError:
            if timer.exists():
                raise
            # A missing unit is already removed; daemon-reload still checks systemd.
        for path in (service, timer):
            _unlink(folder, path.name)
    finally:
        _close(held)
    tools.run(RELOAD, unit=service.name)
    return outcome
