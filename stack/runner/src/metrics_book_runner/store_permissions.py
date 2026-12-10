"""Set shared store controls before any project process exists."""

import errno
import os
import stat
import struct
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
    """Entries a step made under the old marts root (mode 3770) stay its own, and
    this process cannot take them: only root can chown. Such a folder is harmless
    while the kernel refuses a hardlink to a file its maker neither owns nor can
    write; with `fs.protected_hardlinks` off, a step could link sealed inodes into
    it and make rollback and sync reads refuse (D11). Returns the foreign names and
    refuses when there are any and the setting is not 1."""
    foreign = [
        name for name in os.listdir(path) if os.lstat(f"{path}/{name}").st_uid != owner
    ]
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


def main() -> None:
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
            if uri == marts:
                refuse_foreign_entries_without_protected_hardlinks(path, os.geteuid())
            mode = MARTS_ROOT_MODE if uri == marts else SHARED_STORE_MODE
            if stat.S_IMODE(os.fstat(descriptor).st_mode) != mode:
                os.chmod(path, mode)
        finally:
            os.close(descriptor)


if __name__ == "__main__":
    main()
