"""Keep monitoring reads and replacements within real project directories."""

import errno
import os
import pwd
import re
import stat
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError

COMPOSE_PROJECT = re.compile(r"[a-z][a-z0-9_-]{0,39}")

MONITORING = Path(".metrics_book/stack/monitoring")
RUNTIME = MONITORING / "runtime"
# Folders the stack bind-mounts; every entry in them must have one link.
BINDS = (MONITORING / "filesystem", MONITORING / "textfiles")
RUNTIME_FILES = (
    "scrape.yml",
    "alerts.yml",
    "alertmanager.yml",
    "gatus.yml",
    "alertmanager-entrypoint.sh",
    "rules.yml",
)


class MonitoringBindError(ProjectError, RefusalError):
    def __init__(
        self,
        root: Path,
        entry: Path,
        names: str,
        *,
        owner: bool = False,
        directory: bool = False,
        changed: tuple[str, ...] = (),
        rule_override: str | None = None,
    ) -> None:
        value = str(entry.relative_to(root))
        rule = rule_override or (
            f"bind requires an empty .gitkeep and only {names}; "
            "entries must be regular files with link count 1 and at most "
            "1048576 bytes; startup entries and directories must belong "
            "to the current user"
        )
        suggestion = (
            f"remove {value}; the folder may hold only {names}; "
            "restore an empty .gitkeep"
        )
        if not entry.exists() and not entry.is_symlink():
            suggestion = f"restore {value} as a real directory or empty .gitkeep"
        if directory:
            suggestion = f"restore {value} as a real directory without symlinks"
        if owner:
            suggestion = f"run as the owner or fix ownership of {value}"
        if rule_override is not None:
            suggestion = "Restore the generated monitoring configuration"
        refusal = Refusal(codes.DEV_REFUSED, str(MONITORING), value, rule, suggestion)
        RefusalError.__init__(self, [refusal], f"{entry}: {rule}", changed=changed)


def mode_differs(mode: int, executable: bool) -> bool:
    """Whether a project's copy of a monitoring file has a mode other than mb's.

    Git records only content and the executable bit, so a clone made under
    Ubuntu's default umask 002 is group-writable; group write is all a mode may
    add. World write, or a mode a container cannot read, still differs. Files
    mb installs on the host get their own exact modes from mb host-metrics.
    """
    return stat.S_IMODE(mode) & ~stat.S_IWGRP != (0o755 if executable else 0o644)


def validate_path(
    root: Path, path: Path, *, directory: bool, contents: bool = True
) -> None:
    if ".." in path.parts:
        raise ProjectError("monitoring paths cannot traverse parent directories")
    root = root.resolve()
    path = Path(os.path.abspath(path))
    if path == root or not path.is_relative_to(root):
        raise ProjectError("monitoring destination must be inside the project")
    current = root
    for part in path.relative_to(root).parts:
        current /= part
        try:
            mode = current.lstat().st_mode
        except FileNotFoundError:
            continue
        expected = stat.S_ISDIR if current != path or directory else stat.S_ISREG
        if not expected(mode):
            raise ProjectError(
                f"{current}: monitoring paths must be real directories and "
                "regular files, never symlinks"
            )
    if directory and contents and path.is_dir():
        for child in path.rglob("*"):
            mode = child.lstat().st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise ProjectError(
                    f"{child}: monitoring paths cannot contain symlinks "
                    "or special files"
                )


def create_textfiles_bind(root: Path) -> tuple[str, ...]:
    changed: list[str] = []
    current = root
    descriptor = None
    try:
        descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        created = False
        for part in (*(MONITORING / "textfiles").parts, None):
            if os.fstat(descriptor).st_uid != os.getuid():
                raise PermissionError(errno.EPERM, "foreign owner", str(current))
            if created and os.listdir(descriptor):
                raise OSError(
                    errno.ENOTEMPTY, "created directory is not empty", str(current)
                )
            if part is None:
                break
            current /= part
            created = False
            if part == "textfiles":
                try:
                    previous_umask = os.umask(0o022)
                    try:
                        os.mkdir(part, 0o755, dir_fd=descriptor)
                    finally:
                        os.umask(previous_umask)
                    created = True
                    changed.append(str(current.relative_to(root)))
                except FileExistsError:
                    created = False
            child = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor
            )
            os.close(descriptor)
            descriptor = child
        current /= ".gitkeep"
        try:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            marker = os.open(".gitkeep", flags, 0o644, dir_fd=descriptor)
        except FileExistsError:
            return tuple(changed)
        changed.append(str(current.relative_to(root)))
        try:
            os.fchmod(marker, 0o644)
        finally:
            os.close(marker)
        return tuple(changed)
    except OSError as error:
        raise MonitoringBindError(
            root,
            current,
            ".gitkeep or collector files",
            owner=error.errno == errno.EPERM,
            directory=current.name != ".gitkeep",
            changed=tuple(changed),
        ) from error
    finally:
        if descriptor is not None:
            os.close(descriptor)


def check_bind_directories(
    root: Path,
    *,
    require_textfiles: bool = True,
    create_textfiles: bool = False,
    host_root: Path = Path("/"),
) -> tuple[str, ...]:
    changed: list[str] = []
    try:
        return _check_bind_directories(
            root,
            changed,
            require_textfiles=require_textfiles,
            create_textfiles=create_textfiles,
            host_root=host_root,
        )
    except RefusalError as error:
        error.changed = tuple(changed) + error.changed
        raise
    except ProjectError as error:
        raise MonitoringBindError(
            root,
            root / MONITORING,
            "",
            changed=tuple(changed),
            rule_override=str(error),
        ) from error


def _check_bind_directories(
    root: Path,
    changed: list[str],
    *,
    require_textfiles: bool = True,
    create_textfiles: bool = False,
    host_root: Path = Path("/"),
) -> tuple[str, ...]:
    for bind in BINDS:
        name = bind.name
        path = root / bind
        allowed = {".gitkeep"}
        if name == "textfiles":
            if create_textfiles:
                changed.extend(create_textfiles_bind(root))
            allowed.update(
                f"metrics_book_host{suffix}.prom"
                for suffix in ("", "_status", "_usage")
            )
        names = ", ".join(sorted(allowed))
        if name == "textfiles":
            names += " and .inventory-[a-z0-9_]{8} temp files"
        try:
            validate_path(root, path, directory=True, contents=False)
        except ProjectError as error:
            raise MonitoringBindError(root, path, names) from error
        if name == "textfiles" and not require_textfiles and not path.exists():
            continue
        if not path.is_dir():
            raise MonitoringBindError(root, path, names)
        marker = path / ".gitkeep"
        if not marker.is_file():
            raise MonitoringBindError(root, marker, names)
        for child in path.iterdir():
            temporary = name == "textfiles" and re.fullmatch(
                r"\.inventory-[a-z0-9_]{8}", child.name
            )
            if child.name not in allowed and not temporary:
                raise MonitoringBindError(root, child, names)
            try:
                info = child.lstat()
            except FileNotFoundError:
                # The collector renames its temporary files atomically.
                continue
            if create_textfiles and info.st_uid != os.getuid():
                raise MonitoringBindError(root, child, names, owner=True)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1
                or info.st_size > 1024 * 1024
            ):
                raise MonitoringBindError(root, child, names)
        if marker.read_bytes() != b"":
            raise MonitoringBindError(root, marker, names)
    configured = os.environ.get("MB_TEXTFILES_PATH")
    if not configured:
        return tuple(changed)
    path = Path(configured)
    expected = host_root / "var/lib/metrics-book/textfiles" / path.name
    if not COMPOSE_PROJECT.fullmatch(path.name):
        raise ProjectError("MB_TEXTFILES_PATH must end in the compose project name")
    if path != expected or path.is_relative_to(root.resolve()):
        raise ProjectError(f"MB_TEXTFILES_PATH must be {expected}, outside the project")
    validate_path(host_root, path, directory=True)
    if not path.is_dir():
        raise ProjectError(
            "Install the host collector before selecting MB_TEXTFILES_PATH"
        )
    try:
        monitor = pwd.getpwnam("metrics-book-monitor").pw_uid
    except KeyError as error:
        raise ProjectError(
            "Install the host collector before selecting MB_TEXTFILES_PATH"
        ) from error
    for component in (path, *path.parents):
        if not component.is_relative_to(host_root):
            break
        info = os.lstat(component)
        owner = monitor if component == path else 0
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != owner
            or (
                stat.S_IMODE(info.st_mode) != 0o755
                if component == path
                else bool(info.st_mode & 0o022)
            )
        ):
            raise ProjectError(
                f"{component}: production textfiles need the installed owner and mode"
            )
    return tuple(changed)
