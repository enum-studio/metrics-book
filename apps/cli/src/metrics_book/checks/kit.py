"""The kit's file checks: the literals and misused roles in each changed report and
custom block (metrics_book.kit). Every finding is a warning, so the check passes."""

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
