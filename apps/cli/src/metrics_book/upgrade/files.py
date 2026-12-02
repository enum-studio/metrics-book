"""Stage all files, install with signals blocked, and retain failed restores."""

import contextlib
import errno
import os
import signal
import stat
import uuid
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from types import FrameType

from metrics_book.brand.assets import ensure_inside, open_folder
from metrics_book.output import codes
from metrics_book.output.refusal import refuse

SIGNALS = {signal.SIGHUP, signal.SIGINT, signal.SIGTERM}


@dataclass(frozen=True)
class PendingFile:
    relative: str
    folder: int
    name: str
    temporary: str | None
    backup: str | None


@contextlib.contextmanager
def interruptions(*, deferred: bool = False) -> Iterator[list[int]]:
    received: list[int] = []

    def interrupt(signum: int, frame: FrameType | None) -> None:
        received.append(signum)
        if not deferred:
            raise InterruptedError(
                errno.EINTR,
                f"upgrade interrupted by {signal.Signals(signum).name}",
                "project",
            )

    previous = {number: signal.signal(number, interrupt) for number in SIGNALS}
    try:
        yield received
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)


def preflight(root: Path, changed: tuple[str, ...]) -> None:
    for relative in changed:
        target = root / relative
        ensure_inside(root, target)
        folder = target.parent
        while not folder.exists():
            folder = folder.parent
        if not os.access(folder, os.W_OK | os.X_OK):
            raise PermissionError(
                errno.EACCES, "target folder is not writable", relative
            )


def _rollback(pending: list[PendingFile]) -> tuple[list[str], set[str]]:
    errors: list[str] = []
    retained: set[str] = set()
    for item in reversed(pending):
        try:
            if item.backup is not None:
                os.replace(
                    item.backup,
                    item.name,
                    src_dir_fd=item.folder,
                    dst_dir_fd=item.folder,
                )
            else:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(item.name, dir_fd=item.folder)
        except OSError as error:
            errors.append(f"{item.relative}: {error.strerror}")
            if item.backup is not None:
                retained.add(item.backup)
    return errors, retained


def _cleanup(
    root: Path, pending: list[PendingFile], created: set[Path], retained: set[str]
) -> list[str]:
    errors: list[str] = []
    for item in pending:
        for name in (item.temporary, item.backup):
            if name is None or name in retained:
                continue
            try:
                os.unlink(name, dir_fd=item.folder)
            except FileNotFoundError:
                continue
            except OSError as error:
                errors.append(f"{item.relative}: {name}: {error.strerror}")
        try:
            os.close(item.folder)
        except OSError as error:
            errors.append(f"{item.relative}: {error.strerror}")
    for folder in sorted(created, key=lambda path: len(path.parts), reverse=True):
        try:
            folder.rmdir()
        except OSError as error:
            if error.errno not in (errno.ENOENT, errno.ENOTEMPTY, errno.EEXIST):
                errors.append(f"{folder.relative_to(root)}: {error.strerror}")
    return errors


def write_changes(
    root: Path,
    changed: tuple[str, ...],
    contents: Mapping[str, bytes],
    *,
    dry_run: bool,
) -> None:
    preflight(root, changed)
    if dry_run:
        return
    pending: list[PendingFile] = []
    created: set[Path] = set()
    failure: BaseException | None = None
    current = "project"
    with interruptions(deferred=True) as received:
        try:
            for relative in changed:
                current = relative
                target = root / relative
                for parent in target.parents:
                    if parent == root or parent.exists():
                        break
                    created.add(parent)
                folder = open_folder(
                    root, tuple(Path(relative).parts[:-1]), create=True
                )
                name = target.name
                backup = f".mb-upgrade-{uuid.uuid4().hex}" if target.exists() else None
                temporary = (
                    f".mb-upgrade-{uuid.uuid4().hex}" if relative in contents else None
                )
                pending.append(PendingFile(relative, folder, name, temporary, backup))
                if backup is not None:
                    os.link(
                        name,
                        backup,
                        src_dir_fd=folder,
                        dst_dir_fd=folder,
                        follow_symlinks=False,
                    )
                if temporary is not None:
                    mode = stat.S_IMODE(target.stat().st_mode) if backup else 0o644
                    descriptor = os.open(
                        temporary,
                        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                        0o600,
                        dir_fd=folder,
                    )
                    with os.fdopen(descriptor, "wb") as output:
                        output.write(contents[relative])
                        output.flush()
                        if backup is None and target.suffix == ".sh":
                            mode = 0o755
                        os.fchmod(output.fileno(), mode)
                        os.fsync(output.fileno())
                if received:
                    raise InterruptedError(
                        errno.EINTR, "upgrade interrupted before installation", current
                    )
        except BaseException as error:
            failure = error

        # Deferred handlers also cover multiple signals released together on unmask.
        rollback_errors: list[str] = []
        retained: set[str] = set()
        previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            if failure is None:
                try:
                    for item in pending:
                        current = item.relative
                        if item.temporary is None:
                            os.unlink(item.name, dir_fd=item.folder)
                        else:
                            os.replace(
                                item.temporary,
                                item.name,
                                src_dir_fd=item.folder,
                                dst_dir_fd=item.folder,
                            )
                except BaseException as error:
                    failure = error
                    rollback_errors, retained = _rollback(pending)
            cleanup_errors = _cleanup(root, pending, created, retained)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)

        if rollback_errors or cleanup_errors:
            refusal = refuse(
                codes.FILESYSTEM,
                "the upgrade could not restore every file"
                if rollback_errors
                else "upgrade temporary files must be removed",
                field=(rollback_errors or cleanup_errors)[0].split(": ", 1)[0],
                value=str(failure) if failure else "; ".join(cleanup_errors),
                suggestion=(
                    "inspect git diff and retained .mb-upgrade-* backups; restore "
                    "the named files and remove temporary files before retrying"
                ),
            )
            refusal.details.update(
                rollback_errors=rollback_errors, cleanup_errors=cleanup_errors
            )
            raise refusal from failure
        if isinstance(failure, OSError):
            raise OSError(failure.errno, failure.strerror, current) from failure
        if failure is not None:
            raise failure
        if received:
            refusal = refuse(
                codes.UPGRADE_CHECK_FAILED,
                f"all {len(changed)} file changes were applied and none was rolled "
                "back; a signal stopped the upgrade before its check ran",
                field="signal",
                value=", ".join(signal.Signals(number).name for number in received),
                suggestion=(
                    "nothing has checked these files: run mb check --all --json, "
                    "commit only if it passes, otherwise run the undo commands"
                ),
            )
            refusal.details["written"] = [name for name in changed if name in contents]
            refusal.details["deleted"] = [
                name for name in changed if name not in contents
            ]
            raise refusal
