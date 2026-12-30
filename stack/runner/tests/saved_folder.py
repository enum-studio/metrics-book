"""A folder of real runs, saved once and put back in its place for each test.

What a run leaves holds absolute paths: the lake's catalog, the serving config, a
bundle of artifacts, a dlt schema. A copy in another folder would need each of them
rewritten. So a test gets its copy at the path the runs were made at: the folder is
removed and copied again from the saved one, which no test is given. Nothing a test
writes, adds, links or removes there reaches the next one. Two tests of one worker
never run at the same time, and each worker has a folder of its own.

A test closes every DuckDB connection it opens there: a process that still has a file
open is given the old one for the same path.
"""

import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path


def put(source: Path, destination: Path) -> None:
    """Makes destination a copy of source: `cp -a` keeps modes, times, links and, on
    Linux, files with more than one name. A file's inode and change time are new, so
    the runner reads a copied generation in full before it serves it."""
    if destination.exists():
        shutil.rmtree(destination)
    subprocess.run(["cp", "-a", str(source), str(destination)], check=True)


@dataclass(frozen=True)
class SavedFolder:
    folder: Path
    saved: Path

    @classmethod
    def of(cls, folder: Path) -> "SavedFolder":
        """Saves folder as it is now."""
        saved = folder.with_name(folder.name + "_saved")
        put(folder, saved)
        return cls(folder, saved)

    def restore(self) -> None:
        put(self.saved, self.folder)
