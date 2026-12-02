"""Copy out what installing the workspace packages changed in a venv.

Usage: venv_delta.py BASE FULL OUT

BASE is the venv with third-party dependencies only, FULL the same venv after
the workspace packages were installed into it. Every file, link and directory
of FULL that BASE lacks or holds differently is copied to OUT under FULL's
absolute path, with the ancestors it needs. Copied over BASE, OUT gives FULL.
The jobs image keeps BASE as a layer that changes only with the lock, so a
code change adds only this small one. A copy cannot remove a file, so the
script refuses when FULL lacks anything BASE has.
"""

import filecmp
import os
import shutil
import stat
import sys
from pathlib import Path


def differs(base: Path, full: Path) -> bool:
    if not base.exists(follow_symlinks=False):
        return True
    old, new = base.lstat(), full.lstat()
    if stat.S_IFMT(old.st_mode) != stat.S_IFMT(new.st_mode):
        return True
    if (old.st_mode, old.st_uid, old.st_gid) != (new.st_mode, new.st_uid, new.st_gid):
        return True
    if full.is_symlink():
        return base.readlink() != full.readlink()
    if full.is_dir():
        return False
    return not filecmp.cmp(base, full, shallow=False)


def copy_mode_and_times(source: Path, target: Path) -> None:
    status = source.stat()
    os.chmod(target, stat.S_IMODE(status.st_mode))
    os.utime(target, ns=(status.st_atime_ns, status.st_mtime_ns))


def place_parents(full: Path, out: Path) -> None:
    """Create the ancestors of full that out lacks, with full's owners."""
    for source in reversed(full.parents):
        made = out / source.relative_to("/")
        if not made.is_dir():
            made.mkdir()
            owner = source.stat()
            os.chown(made, owner.st_uid, owner.st_gid)


def main(base: Path, full: Path, out: Path) -> int:
    missing = [
        str(Path(root, name).relative_to(base))
        for root, directories, files in os.walk(base)
        for name in (*directories, *files)
        if not (full / Path(root, name).relative_to(base)).exists(follow_symlinks=False)
    ]
    if missing:
        print(f"venv_delta: {full} lacks what {base} has:", file=sys.stderr)
        print(*missing[:20], sep="\n", file=sys.stderr)
        return 1
    copied = 0
    for root, directories, files in os.walk(full):
        for name in (*directories, *files):
            source = Path(root, name)
            if not differs(base / source.relative_to(full), source):
                continue
            target = out / source.relative_to("/")
            place_parents(source, out)
            if source.is_symlink():
                target.symlink_to(source.readlink())
            elif source.is_dir():
                target.mkdir(exist_ok=True)
                copy_mode_and_times(source, target)
            else:
                shutil.copy2(source, target)
            owner = source.lstat()
            os.lchown(target, owner.st_uid, owner.st_gid)
            copied += 1
    # Directory times change as their contents land, so set them last.
    copy_mode_and_times(Path("/"), out)
    for root, directories, _ in os.walk(out, topdown=False):
        for name in directories:
            made = Path(root, name)
            if made.is_symlink():
                continue
            copy_mode_and_times(Path("/") / made.relative_to(out), made)
    print(f"venv_delta: {copied} entries of {full} differ from {base}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 4:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    sys.exit(main(*(Path(argument).absolute() for argument in sys.argv[1:])))
