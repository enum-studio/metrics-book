import builtins
import errno
import io
import os
import shutil
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

SIGNALS = r"""
import os, signal, sys
from pathlib import Path
from metrics_book.output.dry_run import atomic_applied
root, kind, name, when = Path(sys.argv[1]), *sys.argv[2:5]
fired = False
fail_next = False

def fire(path, moment):
    global fired, fail_next
    if fail_next and moment == "before":
        fail_next = False
        raise PermissionError(13, "injected landing failure", str(path))
    if fired or Path(path) != root / name or moment != when:
        return
    fired = True
    if kind == "error":
        if moment == "after":
            # A failed syscall has not landed; fail the next operation instead.
            fail_next = True
            return
        raise PermissionError(13, "injected landing failure", str(path))
    number = {"int": signal.SIGINT, "kill": signal.SIGKILL, "term": signal.SIGTERM,
              "sigint": signal.SIGINT, "hup": signal.SIGHUP}[kind]
    send(number)

def send(number):
    os.kill(os.getpid(), number)

replace, unlink = os.replace, os.unlink

def replaced(source, target, *args, **kwargs):
    fire(target, "before")
    result = replace(source, target, *args, **kwargs)
    fire(target, "after")
    return result

def deleted(path, *args, **kwargs):
    fire(path, "before")
    result = unlink(path, *args, **kwargs)
    fire(path, "after")
    return result

os.replace, os.unlink = replaced, deleted
"""

DRIVER = (
    SIGNALS
    + r"""
def apply(pending):
    if (pending / "templates.lock.yml").read_text() == "removed\n":
        return
    (pending / "sample.sql").unlink(missing_ok=True)
    (pending / "transform/macros/staging_adapters.sql").write_text("{}\n")
    # A retry uses the record already landed, before any sample file was deleted.
    drops = pending / "warehouse_drops.yml"
    if "reviewed sample entry" not in drops.read_text():
        drops.write_text(drops.read_text() + "reviewed sample entry\n")
    (pending / "templates.lock.yml").write_text("removed\n")

atomic_applied(
    root, apply, first=("warehouse_drops.yml",), last=("templates.lock.yml",)
)
"""
)


WRITES = os.O_WRONLY | os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_TRUNC


@contextmanager
def immutable(*paths: Path) -> Iterator[None]:
    """Refuse changes to paths as macOS refuses them under UF_IMMUTABLE, on any OS.

    Linux has no unprivileged immutable flag, so the lock sits at the os calls.
    A locked file cannot be written, removed, renamed, linked or changed in mode
    or times; a locked folder cannot gain, lose or rename an entry. copystat
    carries the lock to a copy, as it carries st_flags on macOS.
    """
    locked = {_identity(os.lstat(path)) for path in paths}

    def refuse(path: Any, dir_fd: int | None, *, entry: bool, parent: bool) -> None:
        if isinstance(path, int):
            identities = {_identity(os.fstat(path))} if entry else set()
        else:
            name = os.fspath(path)
            targets = [name] if entry else []
            targets += [os.path.dirname(name) or "."] if parent else []
            identities = set()
            for target in targets:
                try:
                    identities.add(_identity(os.lstat(target, dir_fd=dir_fd)))
                except FileNotFoundError:
                    continue
        if identities & locked:
            raise PermissionError(errno.EPERM, os.strerror(errno.EPERM), path)

    def written(path: Any, dir_fd: int | None) -> None:
        # Writing an existing file needs the file; creating one needs its folder.
        try:
            exists = isinstance(path, int) or bool(os.lstat(path, dir_fd=dir_fd))
        except FileNotFoundError:
            exists = False
        refuse(path, dir_fd, entry=exists, parent=not exists)

    real_os = {
        name: getattr(os, name)
        for name in (
            *("unlink", "remove", "rmdir", "mkdir", "link"),
            *("rename", "replace", "chmod", "utime", "open"),
        )
    }
    real_open, real_copystat = builtins.open, shutil.copystat

    def removing(call: Callable[..., Any]) -> Callable[..., Any]:
        def removed(path: Any, *args: Any, dir_fd: int | None = None, **kw: Any) -> Any:
            refuse(path, dir_fd, entry=True, parent=True)
            return call(path, *args, dir_fd=dir_fd, **kw)

        return removed

    def moving(call: Callable[..., Any]) -> Callable[..., Any]:
        def moved(
            source: Any,
            target: Any,
            *,
            src_dir_fd: int | None = None,
            dst_dir_fd: int | None = None,
            **kw: Any,
        ) -> Any:
            refuse(source, src_dir_fd, entry=True, parent=call is not real_os["link"])
            refuse(target, dst_dir_fd, entry=True, parent=True)
            return call(
                source, target, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd, **kw
            )

        return moved

    def changing(call: Callable[..., Any]) -> Callable[..., Any]:
        def changed(path: Any, *args: Any, dir_fd: int | None = None, **kw: Any) -> Any:
            refuse(path, dir_fd, entry=True, parent=False)
            return call(path, *args, dir_fd=dir_fd, **kw)

        return changed

    def made(path: Any, *args: Any, dir_fd: int | None = None, **kw: Any) -> Any:
        refuse(path, dir_fd, entry=False, parent=True)
        return real_os["mkdir"](path, *args, dir_fd=dir_fd, **kw)

    def opened_fd(
        path: Any, flags: int, *args: Any, dir_fd: int | None = None, **kw: Any
    ) -> int:
        if flags & WRITES:
            written(path, dir_fd)
        return real_os["open"](path, flags, *args, dir_fd=dir_fd, **kw)

    def opened(file: Any, mode: str = "r", *args: Any, **kw: Any) -> Any:
        if set(mode) & set("wax+"):
            written(file, None)
        return real_open(file, mode, *args, **kw)

    def copied(source: Any, target: Any, **kw: Any) -> None:
        real_copystat(source, target, **kw)
        if _identity(os.lstat(source)) in locked:
            locked.add(_identity(os.lstat(target)))

    replacements = {
        **{name: removing(real_os[name]) for name in ("unlink", "remove", "rmdir")},
        **{name: moving(real_os[name]) for name in ("link", "rename", "replace")},
        **{name: changing(real_os[name]) for name in ("chmod", "utime")},
        "mkdir": made,
        "open": opened_fd,
    }
    # shutil and pathlib ask these sets what a function supports.
    supports = (os.supports_dir_fd, os.supports_fd, os.supports_follow_symlinks)
    for name, call in replacements.items():
        setattr(os, name, call)
        for support in supports:
            if real_os[name] in support:
                support.add(call)
    builtins.open = io.open = opened
    shutil.copystat = copied
    try:
        yield
    finally:
        for name, call in real_os.items():
            setattr(os, name, call)
        for support in supports:
            support.difference_update(replacements.values())
        builtins.open = io.open = real_open
        shutil.copystat = real_copystat


def _identity(status: os.stat_result) -> tuple[int, int]:
    return status.st_dev, status.st_ino
