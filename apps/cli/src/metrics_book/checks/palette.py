"""The palette check: the project's palette against the rules, and every report's
palette block and colours (metrics_book.palettes).

It runs when the stack.yml, a palettes/ file or a report changes: a new palette
makes every report's block stale, though no report changed.
"""

from pathlib import Path

from metrics_book.checks.files import is_test_fixture
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.palettes.reports import project_of
from metrics_book.semantic_roots import REPORT_SUFFIX

PALETTES = "{python} -m metrics_book.palettes"


def is_palette_input(path: Path) -> bool:
    """A project's palette input; a test fixture's is test data, which may be
    an older project format on purpose."""
    return not is_test_fixture(path) and project_of(path) is not None


def is_report(path: Path) -> bool:
    """A report: the files mb fmt writes a block into."""
    return is_palette_input(path) and path.suffix == REPORT_SUFFIX


register(
    Check(
        "palettes", "semantic", words(f"{PALETTES} --json {{files}}"), is_palette_input
    )
)
