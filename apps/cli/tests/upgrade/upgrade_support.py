import os
import stat
import subprocess
from pathlib import Path

from metrics_book import __version__
from metrics_book.dbt_packages import package_git_environment


def snapshot(root: Path) -> dict[str, tuple[int, bytes | str | None]]:
    result: dict[str, tuple[int, bytes | str | None]] = {}
    for folder, names, files in os.walk(root):
        names[:] = [name for name in names if name != ".git"]
        for name in names + files:
            path = Path(folder, name)
            relative = path.relative_to(root).as_posix()
            mode = stat.S_IMODE(path.lstat().st_mode)
            if path.is_symlink():
                result[relative] = (mode, os.readlink(path))
            elif path.is_dir():
                result[relative + "/"] = (mode, None)
            else:
                result[relative] = (mode, path.read_bytes())
    return result


def commit(root: Path) -> None:
    for args in (("add", "."), ("commit", "--allow-empty", "-qm", "Prepare upgrade")):
        subprocess.run(
            ["git", *args],
            cwd=root,
            env=package_git_environment(),
            check=True,
            capture_output=True,
        )


CORE = __version__
