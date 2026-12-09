import re
from pathlib import Path

from metrics_book import project
from metrics_book.brand.assets import ensure_inside


def set_top_level(text: str, key: str, value: str) -> str | None:
    """stack.yml's text with the top-level key's version or number set to value,
    the rest of the file as it was; None when there is not exactly one such line."""
    result, count = re.subn(
        rf"^((?:{key}|\"{key}\"|'{key}'):[ \t]*)"
        r"(?:\"[0-9.]+\"|'[0-9.]+'|[0-9.]+)(?=[ \t]*(?:#|\r?$))",
        rf"\g<1>{value}",
        text,
        count=1,
        flags=re.MULTILINE,
    )
    return result if count == 1 else None


def write_core_format(root: Path) -> None:
    """Writes the format this core reads into the project's stack.yml before a
    migration reads the project: the core's readers read that format only, and
    every migration in the chain reads with them. mb upgrade writes the target
    format again after the last migration."""
    stack = root / project.STACK_FILE
    ensure_inside(root, stack)
    text = set_top_level(stack.read_text(newline=""), "format", str(project.FORMAT))
    if text is None:
        raise project.ProjectError(
            f"{project.STACK_FILE}: cannot rewrite the format line"
        )
    stack.write_text(text, newline="")
