"""A warning when a project's AML keeps the api from reusing compiled SQL.

The api keeps a query's compiled SQL with a date bound only when the published
catalog says the AML has a fixed calendar (`calendar_replay_version`, written
from `semantic_source_catalog(...).fixed_calendar_source`). One token anywhere
in the project turns that off for every dataset, and nothing said so: every
page read then pays the api's proof compile for every query, warm or cold.
This names the first such token, so the cost is visible in `mb check`.
"""

from collections.abc import Iterator, Sequence
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_source import fixed_calendar_refusal

RULE = (
    "The api keeps compiled SQL with a date bound only when every AML token "
    "is a fixed calendar: no call outside the allowed functions, no clock word "
    "or string Postgres reads as the clock, no comment in a heredoc"
)
SUGGESTION = (
    "Compute the expression in the dbt mart and point the dimension at the new "
    "column, or use an allowed function"
)
# What each refusal of semantic_source.calendar_refusal means, for the warning.
WHY = {
    "call": "a call outside the allowed functions",
    "clock": "a clock word",
    "comment_or_escape": "a comment or escape in a heredoc",
    "interpolation": "an interpolated AML value",
    "unicode_escape": "a Unicode escape string",
    "joined_strings": "two strings a line break joins",
    "file_not_read": "an AML file whose suffix is not .aml",
}


def calendar_replay_warnings(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> Iterator[Problem]:
    """One warning for the first AML token that keeps compiled SQL from being
    reused, read from the check the catalog flag uses. A warning: `mb check`
    shows it and still passes."""
    refusal = fixed_calendar_refusal(root)
    if refusal is None:
        return
    text = " ".join(refusal.text.split())
    shown = text if len(text) <= 80 else f"{text[:77]}..."
    yield Problem(
        root / refusal.path,
        refusal.line,
        f"{shown!r}, {WHY.get(refusal.rule, refusal.rule)}, keeps the api from "
        "reusing compiled SQL with a date bound: every page read compiles each "
        "query again",
        codes.SEMANTIC_SQL_NOT_KEPT,
        "definition",
        shown,
        RULE,
        SUGGESTION,
        severity="warning",
    )
