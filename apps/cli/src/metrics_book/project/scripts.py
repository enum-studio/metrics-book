"""A script of the project's own, in blocks/ or shell/: a regular UTF-8 file of
at most SCRIPT_MAX_BYTES, never a link."""

from pathlib import Path
from typing import Final

from metrics_book.project.inputs import project_file_findings

SCRIPT_MAX_BYTES: Final = 256 * 1024
SCRIPT_NAME: Final = r"[a-z][a-z0-9_]*\.js"


def folder_file_findings(root: Path, folder: str) -> list[dict[str, object]]:
    """The links and unreadable entries under one folder of the project."""
    return [
        found
        for found in project_file_findings(root)
        if str(found["field"]).split("/")[0] == folder
    ]


def oversize(path: Path) -> int | None:
    """The file's size in bytes when it is over the limit."""
    size = path.stat().st_size
    return size if size > SCRIPT_MAX_BYTES else None


def script_text(path: Path) -> str | None:
    """The file's text, or None when it is not UTF-8."""
    try:
        return path.read_bytes().decode("utf-8")
    except UnicodeDecodeError:
        return None


def shell_scripts(root: Path) -> list[str]:
    """The project's navigation scripts as shell.yml names them: each regular
    file shell/*.js, links left out."""
    folder = root / "shell"
    if folder.is_symlink() or not folder.is_dir():
        return []
    return sorted(
        f"shell/{path.name}"
        for path in folder.glob("*.js")
        if path.is_file() and not path.is_symlink()
    )
