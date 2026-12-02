"""Check derived budget rules when their limits or generated files change."""

from pathlib import Path

from metrics_book.checks.files import is_test_fixture
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.perf.format import CORE_RULES, PROJECT_RULES, roots_for

PERF_RULES = "{python} -m metrics_book.perf.format"


def is_perf_input(path: Path) -> bool:
    return not is_test_fixture(path) and bool(roots_for(path))


def is_rules_file(path: Path) -> bool:
    return path == CORE_RULES or any(
        path.relative_to(parent) == PROJECT_RULES
        for parent in path.parents
        if (parent / "stack.yml").is_file()
    )


register(
    Check("perf_rules", "perf", words(f"{PERF_RULES} --json {{files}}"), is_perf_input)
)
