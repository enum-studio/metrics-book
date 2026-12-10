"""Set shared store controls before any project process exists."""

import errno
import os
import stat
import struct
import sys
from pathlib import Path

PATH_FLAGS = getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | os.O_NOFOLLOW
SHARED_STORE_MODE = 0o2770
# The root's group reads and traverses and nothing more: no step creates,
# renames, unlinks or links here, whatever fs.protected_hardlinks says. The
# supervisor alone writes it (docs/specs/2026-12-09-ducklake-marts.md, D5).
MARTS_ROOT_MODE = 0o2750
# What the root was before a step lost write there. An existing volume in this
# mode is upgraded, its ACL rewritten without group write.
LEGACY_MARTS_ROOT_MODE = 0o3770


def root_acl_bytes(permissions: int) -> bytes:
    undefined = 0xFFFFFFFF
    return struct.pack("<I", 2) + b"".join(
        struct.pack("<HHI", *entry)
        for entry in (
            (1, 7, undefined),
            (2, permissions, 1003),
            (4, 5, undefined),
            (16, 5, undefined),
            (32, 0, undefined),
        )
    )


def root_acl(descriptor: int, permissions: int, *, default: bool = False) -> None:
    attribute = "system.posix_acl_default" if default else "system.posix_acl_access"
    expected = root_acl_bytes(permissions)
    path = f"/proc/self/fd/{descriptor}"
    getter, setter = getattr(os, "getxattr", None), getattr(os, "setxattr", None)
    lister, remover = getattr(os, "listxattr", None), getattr(os, "removexattr", None)
    if not all(callable(f) for f in (getter, setter, lister, remover)):
        raise OSError(errno.ENOTSUP, "Store access lists are unavailable")
    assert (
        callable(getter) and callable(setter) and callable(lister) and callable(remover)
    )
    try:
        if getter(path, attribute) == expected:
            return
    except OSError as error:
        if error.errno != errno.ENODATA:
            raise
    try:
        setter(path, attribute, expected)
    except OSError as error:
        if error.errno not in (errno.ENOSPC, errno.E2BIG):
            raise
        # An old owner may have exhausted root metadata space before upgrade.
        for name in lister(path):
            if name.startswith("user."):
                remover(path, name)
        setter(path, attribute, expected)


PROTECTED_HARDLINKS = "/proc/sys/fs/protected_hardlinks"


def refuse_foreign_entries_without_protected_hardlinks(
    path: str, owner: int, *, setting: str = PROTECTED_HARDLINKS
) -> list[str]:
    """Bootstrap removes the entries a step made under the old marts root (mode
    3770) before this runs. What stays has another owner, or is a step folder the
    step identity could not empty, and this process cannot take it: only root can
    chown. Such an entry is harmless while the kernel refuses a hardlink to a file
    its maker neither owns nor can write; with `fs.protected_hardlinks` off, a step
    could link sealed inodes into one and make rollback and sync reads refuse
    (D11). Returns the foreign names and refuses when there are any and the
    setting is not 1."""
    foreign = []
    for name in os.listdir(path):
        try:
            if os.lstat(f"{path}/{name}").st_uid != owner:
                foreign.append(name)
        except FileNotFoundError:
            continue
    if not foreign:
        return []
    try:
        enabled = Path(setting).read_text().strip() == "1"
    except OSError:
        enabled = False
    if not enabled:
        raise PermissionError(
            "The marts root holds entries a step made under the old root, and "
            "fs.protected_hardlinks is not 1. Set it to 1 on the host, or remove "
            f"these entries as root: {', '.join(sorted(foreign)[:5])}"
        )
    return foreign


STEP_UID = 1000
# A legacy run folder is shallow (<run>/<mart>.parquet). A deeper tree is left
# for the guard rather than walked without bound.
MAX_STEP_ENTRY_DEPTH = 32


def _listing(directory: int) -> list[str]:
    """The names in a folder held by a descriptor, O_PATH included."""
    readable = os.open(".", os.O_RDONLY | os.O_DIRECTORY, dir_fd=directory)
    try:
        return os.listdir(readable)
    finally:
        os.close(readable)


def _open_own_folder(parent: int, name: str, expected: os.stat_result) -> int:
    """A readable descriptor of the step identity's own folder, whatever mode the
    step left on it: it is pinned without read (O_PATH), its inode and owner are
    checked, and only then is it opened to the owner alone."""
    if not hasattr(os, "O_PATH"):
        # macOS, where only the unit tests run: no O_PATH and no /proc.
        os.chmod(name, 0o700, dir_fd=parent, follow_symlinks=False)
    held = os.open(name, PATH_FLAGS, dir_fd=parent)
    try:
        info = os.fstat(held)
        if (info.st_dev, info.st_ino) != (expected.st_dev, expected.st_ino):
            raise OSError(errno.ESTALE, "Legacy step folder changed", name)
        if info.st_uid != os.geteuid():
            raise PermissionError(
                errno.EPERM, "Legacy step folder has another owner", name
            )
        if hasattr(os, "O_PATH"):
            # The owner may always change its own folder's mode.
            os.chmod(f"/proc/self/fd/{held}", 0o700)
        return os.open(".", os.O_RDONLY | os.O_DIRECTORY, dir_fd=held)
    finally:
        os.close(held)


def _empty_own_folder(
    parent: int, name: str, expected: os.stat_result, depth: int
) -> None:
    if depth > MAX_STEP_ENTRY_DEPTH:
        raise OSError(errno.ELOOP, "Legacy step folder is too deep", name)
    folder = _open_own_folder(parent, name, expected)
    try:
        for child in os.listdir(folder):
            entry = os.stat(child, dir_fd=folder, follow_symlinks=False)
            if stat.S_ISDIR(entry.st_mode):
                _empty_own_folder(folder, child, entry, depth + 1)
                os.rmdir(child, dir_fd=folder)
            else:
                # Unlinking never follows a link and needs no right on the file.
                os.unlink(child, dir_fd=folder)
    finally:
        os.close(folder)


def empty_step_entries(root: int) -> list[str]:
    """Run as the step identity, which owns what it made under the old marts root
    (mode 3770): empties each of its own folders there, never following a link.
    The root has no group write, so the empty folders stay for the root's owner
    to remove (`remove_emptied_step_entries`). Returns the names it left full;
    the guard decides about those."""
    left = []
    for name in _listing(root):
        try:
            entry = os.stat(name, dir_fd=root, follow_symlinks=False)
            if entry.st_uid == os.geteuid() and stat.S_ISDIR(entry.st_mode):
                _empty_own_folder(root, name, entry, 0)
        except OSError:
            left.append(name)
    return sorted(left)


def remove_emptied_step_entries(root: int, *, step: int = STEP_UID) -> list[str]:
    """Run as the root's owner: removes the step identity's entries from the root.
    A folder goes only once the step identity emptied it; rmdir refuses one that
    is not empty, and those stay for the guard. Returns the names removed."""
    removed = []
    for name in _listing(root):
        try:
            entry = os.stat(name, dir_fd=root, follow_symlinks=False)
            if entry.st_uid != step:
                continue
            if stat.S_ISDIR(entry.st_mode):
                os.rmdir(name, dir_fd=root)
            else:
                os.unlink(name, dir_fd=root)
        except OSError:
            continue
        removed.append(name)
    return sorted(removed)


def settle_marts_root(
    descriptor: int,
    path: str,
    owner: int,
    *,
    step: int = STEP_UID,
    setting: str = PROTECTED_HARDLINKS,
) -> list[str]:
    """Removes the step identity's emptied entries, then refuses whatever foreign
    entry stays unless `fs.protected_hardlinks` is 1. Returns the names removed."""
    removed = remove_emptied_step_entries(descriptor, step=step)
    # Logged before the guard, which may refuse, so a refused start still says
    # what it removed.
    report("removed step entries from the marts root", removed)
    refuse_foreign_entries_without_protected_hardlinks(path, owner, setting=setting)
    return removed


def report(action: str, names: list[str]) -> None:
    """One bounded line for the container log. The names are a step's own, so
    each is quoted and only five are shown."""
    if names:
        shown = ", ".join(repr(name) for name in names[:5])
        more = f" and {len(names) - 5} more" if len(names) > 5 else ""
        sys.stderr.write(f"store_permissions: {action} ({len(names)}): {shown}{more}\n")


def main() -> None:
    phase = sys.argv[1:2]
    if phase == ["--empty-step-entries"]:
        descriptor = os.dup(int(os.environ["RUNNER_MARTS_FD"]))
        try:
            report(
                "could not empty step folders in the marts root",
                empty_step_entries(descriptor),
            )
        finally:
            os.close(descriptor)
        return
    if phase == ["--settle-marts"]:
        descriptor = os.dup(int(os.environ["RUNNER_MARTS_FD"]))
        try:
            if os.fstat(descriptor).st_uid != os.geteuid():
                raise PermissionError("Only the marts root's owner settles it")
            settle_marts_root(descriptor, f"/proc/self/fd/{descriptor}", os.geteuid())
        finally:
            os.close(descriptor)
        return
    if phase:
        raise SystemExit(2)
    marts = os.environ.get("MARTS_URI")
    for uri in os.environ["RUNNER_SHARED_STORE_URIS"].split():
        descriptor = (
            os.dup(int(os.environ["RUNNER_MARTS_FD"]))
            if uri == marts and "RUNNER_MARTS_FD" in os.environ
            else os.open(Path.from_uri(uri), PATH_FLAGS)
        )
        try:
            info = os.fstat(descriptor)
            if (info.st_uid, info.st_gid) != (os.geteuid(), os.getegid()):
                raise PermissionError(
                    "Shared stores must belong to their configured owner"
                )
            path = f"/proc/self/fd/{descriptor}"
            preserve = canonical = False
            if uri == marts:
                if os.environ.get("RUNNER_MARTS_TRUSTED") != "1":
                    os.chmod(path, 0o700)  # Close the store before reading its ACL.
                getter = getattr(os, "getxattr", None)
                if not callable(getter):
                    raise OSError(errno.ENOTSUP, "Store access lists are unavailable")
                try:
                    access = getter(path, "system.posix_acl_access")
                    canonical = (
                        os.environ.get("RUNNER_MARTS_TRUSTED") == "1"
                        and access in (root_acl_bytes(0), root_acl_bytes(5))
                        and getter(path, "system.posix_acl_default")
                        == root_acl_bytes(0)
                    )
                    preserve = canonical and access == root_acl_bytes(5)
                except OSError as error:
                    if error.errno != errno.ENODATA:
                        raise
                if not canonical:
                    # Owner write permits xattr cleanup with the mask closed.
                    os.chmod(path, 0o700)
                # Closing access first also frees space occupied by legacy ACL entries.
                root_acl(descriptor, 5 if preserve else 0)
                root_acl(descriptor, 0, default=True)
            mode = MARTS_ROOT_MODE if uri == marts else SHARED_STORE_MODE
            if stat.S_IMODE(os.fstat(descriptor).st_mode) != mode:
                os.chmod(path, mode)
        finally:
            os.close(descriptor)


if __name__ == "__main__":
    main()
