"""Remove a stopped renderer's private files with its own uid and no credentials."""

import os
import shutil
import stat
import sys
from pathlib import Path


def cleanup(directory: Path) -> None:
    if directory.is_symlink():
        directory.unlink()
        return
    directory.chmod(stat.S_IRWXU)
    for root, directories, _files in os.walk(directory, followlinks=False):
        for name in directories:
            child = Path(root) / name
            if not child.is_symlink():
                child.chmod(stat.S_IRWXU)
    shutil.rmtree(directory)


if __name__ == "__main__":
    cleanup(Path(sys.stdin.buffer.read().decode()))
