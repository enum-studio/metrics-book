"""Hold the api's unit test files to what loads without a database.

apps/api/vitest.config.ts refuses to load when a listed file reaches a module
that needs one, so then no api test starts at all. A commit runs no test, so
this asks the same question of the same list. It starts no service and takes
about a second.
"""

from pathlib import Path

from metrics_book.checks.files import within
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words

API = Path("apps/api")
SCRIPT = Path("scripts/check_unit_imports.ts")
INPUTS = (
    API / "src",
    API / "test/unit-files.json",
    API / "test/unit-project.ts",
    API / SCRIPT,
    Path("apps/cli/src/metrics_book/checks/unit_imports.py"),
)


def is_read(path: Path) -> bool:
    return (
        not Path("stack.yml").exists()
        and (API / SCRIPT).is_file()
        and within(path, INPUTS)
    )


register(
    Check(
        "unit_imports",
        "api",
        words(f"pnpm --dir {API} exec tsx {SCRIPT.as_posix()}"),
        is_read,
    )
)
