"""Check the core's generated CLI reference when its help or page changes."""

from pathlib import Path

from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words

SCRIPT = Path("apps/cli/scripts/sync_cli_reference.py")
PAGE = Path("apps/docs/src/content/docs/reference/cli/commands.md")


def is_cli_reference_input(path: Path) -> bool:
    return SCRIPT.is_file() and (Path("apps/cli") in path.parents or path == PAGE)


register(
    Check(
        "cli_reference",
        "cli",
        words(f"{{python}} {SCRIPT} --check"),
        is_cli_reference_input,
    )
)
