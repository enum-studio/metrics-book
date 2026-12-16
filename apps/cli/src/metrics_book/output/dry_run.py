"""--dry-run for a command whose writing is done by code of its own: run it on a
copy of the project, then diff the copy against the project. What the diff shows is
what the real run writes, because the same code wrote it, and nothing in the
project is touched."""

import difflib
import errno
import fcntl
import hashlib
import os
import re
import shutil
import signal
import tempfile
import time
from collections.abc import Callable
from dataclasses import replace
from itertools import chain
from pathlib import Path
from types import FrameType

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse

# Not the project's files: Git's, dependencies, caches, and mb's local state, which
# holds the dev passwords and must never reach a copy or a diff.
SKIPPED = {".git", "node_modules", ".venv", "__pycache__", "target", "dbt_packages"}


def _skipped(folder: str | Path, name: str) -> bool:
    return (
        name in SKIPPED
        or (Path(folder).name == ".metrics_book" and name == "state")
        or (name == "backups" and (Path(folder) / "stack.yml").is_file())
    )


def files_under(root: Path) -> dict[str, Path]:
    found: dict[str, Path] = {}
    for folder, names, files in os.walk(root):
        names[:] = [name for name in names if not _skipped(folder, name)]
        for file in files + [n for n in names if Path(folder, n).is_symlink()]:
            if not _skipped(folder, file):
                path = Path(folder, file)
                found[path.relative_to(root).as_posix()] = path
    return found


def preview[Outcome](
    root: Path, apply: Callable[[Path], Outcome]
) -> tuple[Outcome, tuple[str, ...], str]:
    """Runs apply on a copy of root, which may not exist yet. Returns what apply
    returned, the files it changed, and the unified diff of them."""
    with tempfile.TemporaryDirectory() as scratch:
        copy = Path(scratch).resolve() / "project"
        if root.is_dir():
            _copy_project(root, copy)
        else:
            copy.mkdir()
        before = contents(root)
        outcome = apply(copy)
        changed, diff = compare(before, contents(copy), _mode_changes(root, copy))
    return outcome, changed, diff


def applied[Outcome](
    root: Path, apply: Callable[[Path], Outcome]
) -> tuple[Outcome, tuple[str, ...]]:
    """Runs apply on root itself. Returns what it returned and the files it changed."""
    before = contents(root)
    outcome = apply(root)
    return outcome, compare(before, contents(root))[0]


class RollbackError(RefusalError):
    def __init__(self, root: Path, backup: Path, failures: dict[str, OSError]) -> None:
        refusals = []
        for name, error in failures.items():
            target, saved = root / name, backup / name
            suggestion = (
                f"Make {target.parent} writable and copy {saved} to {target}, "
                "preserving modes and links. "
                if saved.exists() or saved.is_symlink()
                else f"Use git restore -- {name} for tracked files, "
                "or remove newly created paths. "
            )
            suggestion += "Save any backups before retrying; leftover cleanup "
            suggestion += "may remove them after an hour."
            refusals.append(
                Refusal(
                    codes.TRANSACTION_ROLLBACK_FAILED,
                    str(target),
                    error.strerror or type(error).__name__,
                    "Rollback must restore every landed path",
                    suggestion,
                )
            )
        super().__init__(
            refusals,
            details={"backup_directory": str(backup) if backup.is_dir() else None},
            changed=tuple(failures),
        )
        self.root = root

    def relative(self) -> None:
        """Writes each refusal's field relative to the project."""
        self.refusals = [
            replace(each, field=Path(each.field).relative_to(self.root).as_posix())
            if Path(each.field).is_relative_to(self.root)
            else each
            for each in self.refusals
        ]


def atomic_applied[Outcome](
    root: Path,
    apply: Callable[[Path], Outcome],
    *,
    first: tuple[str, ...] = (),
    last: tuple[str, ...] = (),
    check: Callable[[], None] | None = None,
) -> tuple[Outcome, tuple[str, ...]]:
    """Stage inside the project and roll back only within this process.

    check, when given, runs on the project after every file has landed, with the
    lock still held and the backups still on disk. Anything it raises, an
    interrupt included, restores every landed file byte for byte, modes too.

    SIGKILL can leave a partial landing. Git records the earlier state; a later
    command discards old staging without reading or restoring its contents.
    """
    root = root.resolve()
    descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    handlers = {
        n: signal.getsignal(n) for n in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
    }
    signals = set(handlers)
    original_mask = signal.pthread_sigmask(signal.SIG_BLOCK, signals)
    interruptible = {"first": True}
    # The mask covers only this thread. A signal that reaches another thread,
    # such as a DuckDB worker, still runs this handler here between two
    # landings, so the handler holds it until the landing loop has finished.
    landing = {"active": False, "held": 0}
    scratch: Path | None = None
    keep_staging = False

    def _interrupted(number: int, frame: FrameType | None) -> None:
        if landing["active"]:
            landing["held"] = landing["held"] or number
            return
        # Consume the guard once even when Python has queued another handler.
        # CPython dispatches pending handlers in ascending signal-number order.
        if interruptible.pop("first", False):
            raise SystemExit(128 + number)

    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise refuse(
                codes.TRANSACTION_BUSY,
                "only one command writes a project at a time",
                field=str(root),
                value="locked",
                suggestion="Wait for the other command to finish, then retry.",
            ) from error
        for number in handlers:
            signal.signal(number, _interrupted)
        signal.pthread_sigmask(signal.SIG_SETMASK, original_mask)
        state = root / ".metrics_book/state"
        for folder in (state.parent, state):
            if folder.is_symlink():
                raise refuse(
                    codes.FILESYSTEM,
                    "atomic staging uses real directories",
                    field=str(folder),
                    value="symlink",
                    suggestion=f"Replace {folder} with a real directory, then retry.",
                )
        state.mkdir(parents=True, exist_ok=True)
        for leftover in state.glob("atomic-*"):
            if not re.fullmatch(r"atomic-[a-z0-9_]{8}", leftover.name):
                continue
            try:
                if leftover.lstat().st_mtime > time.time() - 3600:
                    continue
                if leftover.is_symlink():
                    leftover.unlink()
                elif leftover.is_dir():
                    _discard_staging(leftover)
            except OSError:
                # Another kernel can remove a leftover or deny its removal.
                continue
        scratch = Path(tempfile.mkdtemp(prefix="atomic-", dir=state))
        pending, backup = scratch / "project", scratch / "previous"
        landed: list[str] = []
        created: set[Path] = set()
        existing: set[str] = set()
        try:
            _copy_project(root, pending)
            before = contents(root)
            outcome = apply(pending)
            after = contents(pending)
            changed, _ = compare(before, after, _mode_changes(root, pending))
            ordered = (
                tuple(n for n in first if n in changed)
                + tuple(n for n in changed if n not in first and n not in last)
                + tuple(n for n in last if n in changed)
            )
            writes, existing = set(after), set(before)
            copy_file = _copy_files()
            for name in ordered:
                target = root / name
                parent = target.parent
                while not parent.exists():
                    parent = parent.parent
                if not os.access(parent, os.W_OK | os.X_OK):
                    raise PermissionError(
                        errno.EACCES, "target parent is not writable", str(parent)
                    )
                if name in existing:
                    saved = backup / name
                    saved.parent.mkdir(parents=True, exist_ok=True)
                    copy_file(str(target), str(saved))
                created.update(
                    p
                    for p in target.parents
                    if p.is_relative_to(root) and not p.exists()
                )
            signal.pthread_sigmask(signal.SIG_BLOCK, signals)
            landing["active"] = True
            try:
                for name in ordered:
                    target, source = root / name, pending / name
                    if name in writes:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        os.replace(source, target)
                    else:
                        target.unlink(missing_ok=True)
                    landed.append(name)
            finally:
                # A landing that raised rolls back and exits nonzero on its own
                # error, so a signal held during it is not raised again.
                landing["active"] = False
            if landing["held"] and interruptible.pop("first", False):
                raise SystemExit(128 + landing["held"])
            signal.pthread_sigmask(signal.SIG_SETMASK, original_mask)
            if check is not None:
                check()
            signal.pthread_sigmask(signal.SIG_BLOCK, signals)
        except BaseException as error:
            interruptible.clear()
            signal.pthread_sigmask(signal.SIG_SETMASK, original_mask)
            failures: dict[str, OSError] = {}
            for name in reversed(landed):
                target, saved = root / name, backup / name
                try:
                    if name in existing:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        os.replace(saved, target)
                    else:
                        target.unlink(missing_ok=True)
                except OSError as failure:
                    failures[name] = failure
            for parent in sorted(created, reverse=True):
                try:
                    if parent.exists() and not any(parent.iterdir()):
                        parent.rmdir()
                except OSError as failure:
                    failures[parent.relative_to(root).as_posix()] = failure
            if failures:
                keep_staging = True
                raise RollbackError(root, backup, failures) from error
            if isinstance(error, OSError) and error.filename:
                failed = Path(error.filename)
                if failed.is_relative_to(pending):
                    error.filename = str(root / failed.relative_to(pending))
            raise
        for name in changed:
            for parent in (root / name).parents:
                try:
                    if parent == root or (parent.exists() and any(parent.iterdir())):
                        break
                    if parent.exists():
                        parent.rmdir()
                except OSError:
                    # Empty-folder cleanup cannot refuse an already landed change.
                    break
        return outcome, changed
    finally:
        interruptible.clear()
        try:
            if scratch is not None and not keep_staging:
                _discard_staging(scratch)
        finally:
            signal.pthread_sigmask(signal.SIG_BLOCK, signals)
            for number, handler in handlers.items():
                signal.signal(number, handler)
            os.close(descriptor)
            signal.pthread_sigmask(signal.SIG_SETMASK, original_mask)


def _discard_staging(folder: Path) -> None:
    directories = (
        Path(parent, name) for parent, names, _ in os.walk(folder) for name in names
    )
    for directory in chain((folder,), directories):
        try:
            if not directory.is_symlink():
                directory.chmod(0o700)
        except OSError:
            # Locks and foreign ownership can prevent cleanup of private copies.
            continue
    # Cleanup must neither refuse a landed change nor replace a prepare error.
    shutil.rmtree(folder, ignore_errors=True)


def _copy_project(root: Path, destination: Path) -> None:
    # The installer uses file identity to keep alternate names for a wanted file.
    shutil.copytree(
        root, destination, symlinks=True, ignore=_skip, copy_function=_copy_files()
    )


def _copy_files() -> Callable[[str, str], str]:
    linked: dict[tuple[int, int], str] = {}

    def copy_file(source: str, target: str) -> str:
        status = Path(source).lstat()
        identity = (status.st_dev, status.st_ino)
        if identity in linked:
            os.link(linked[identity], target)
            return target
        linked[identity] = target
        return shutil.copy2(source, target, follow_symlinks=False)

    return copy_file


def contents(root: Path) -> dict[str, bytes]:
    if not root.is_dir():
        return {}
    return {name: _content(path) for name, path in files_under(root).items()}


def _content(path: Path) -> bytes:
    """A file's bytes; a link's target, so a dangling link or one that leaves the
    project is never read through."""
    return os.readlink(path).encode() if path.is_symlink() else path.read_bytes()


def _mode_changes(before: Path, after: Path) -> dict[str, tuple[int, int]]:
    old, new = files_under(before), files_under(after)
    changed: dict[str, tuple[int, int]] = {}
    for name in old.keys() & new.keys():
        modes = (old[name].lstat().st_mode, new[name].lstat().st_mode)
        if modes[0] != modes[1]:
            changed[name] = modes
    return changed


def compare(
    before: dict[str, bytes],
    after: dict[str, bytes],
    modes: dict[str, tuple[int, int]] | None = None,
) -> tuple[tuple[str, ...], str]:
    changed: list[str] = []
    diff: list[str] = []
    for name in sorted(before.keys() | after.keys()):
        old, new = before.get(name), after.get(name)
        mode_change = modes.get(name) if modes else None
        if old == new and mode_change is None:
            continue
        changed.append(name)
        if mode_change:
            diff.extend(
                [
                    f"diff --git a/{name} b/{name}\n",
                    f"old mode {mode_change[0]:06o}\n",
                    f"new mode {mode_change[1]:06o}\n",
                ]
            )
        diff.extend(
            difflib.unified_diff(
                _lines(old, name),
                _lines(new, name),
                fromfile=f"a/{name}" if old is not None else "/dev/null",
                tofile=f"b/{name}" if new is not None else "/dev/null",
            )
        )
    return tuple(changed), "".join(diff)


def _skip(folder: str, names: list[str]) -> set[str]:
    return {name for name in names if _skipped(folder, name)}


def _lines(content: bytes | None, name: str) -> list[str]:
    from metrics_book.dbt_packages import PACKAGE_FILES, package_preview

    name = Path(name).name.casefold()
    if name in PACKAGE_FILES | {"templates.lock.yml"}:
        return package_preview(content, template_lock=name == "templates.lock.yml")
    if content is None:
        return []
    # A font or a picture is named by size and digest: its bytes are no use here.
    if b"\0" in content:
        digest = hashlib.sha256(content).hexdigest()[:12]
        return [f"binary, {len(content)} bytes, sha256 {digest}\n"]
    return content.decode(errors="replace").splitlines(True)
