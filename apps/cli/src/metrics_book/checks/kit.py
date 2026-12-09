"""The kit's file checks: the literals, misused roles and compositions in each
changed report, custom block and page (metrics_book.kit). A literal, a misused
role, a composition or a file that is not UTF-8 refuses and fails the check; a
stale kit variant is a warning."""

from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.kit.files import is_kit_input

register(
    Check(
        "kit",
        "semantic",
        words("{python} -m metrics_book.kit --json {files}"),
        is_kit_input,
        existing_files_only=True,
    )
)
