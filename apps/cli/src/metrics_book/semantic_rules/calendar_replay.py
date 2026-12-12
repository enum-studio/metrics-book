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
from metrics_book.semantic_rules.aml import AmlBlock, Token, files_under, tokenize
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_source import _fixed_calendar_source

RULE = (
    "The api keeps compiled SQL with a date bound only when every AML token "
    "is a fixed calendar: no call outside the allowed functions, no clock word, "
    "no comment in a heredoc"
)
SUGGESTION = (
    "Compute the expression in the dbt mart and point the dimension at the new "
    "column, or use an allowed function"
)


def first_moving_token(tokens: list[Token]) -> Token | None:
    """The first token that keeps `tokens` from being a fixed calendar, or None.

    The check reads each token with the two before it and the one after, so a
    failure on a prefix holds for every longer one: the shortest failing prefix
    ends at the token that fails it, or at the `(` of a call the token before it
    makes."""
    end = tokens[-1]
    if _fixed_calendar_source(tokens):
        return None
    low, high = 0, len(tokens) - 1
    while low < high:
        middle = (low + high) // 2
        if _fixed_calendar_source([*tokens[: middle + 1], end]):
            low = middle + 1
        else:
            high = middle
    token = tokens[low]
    return tokens[low - 1] if token.kind == "(" and low > 0 else token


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
    reused. A warning: `mb check` shows it and still passes."""
    for path in files_under(root, missing_ok=True):
        parts = path.relative_to(root).parts
        if path.suffix.lower() != ".aml" or any(
            part.startswith(".") or part.endswith(".key") for part in parts
        ):
            continue
        token = first_moving_token(tokenize(path.read_text(), path))
        if token is None:
            continue
        text = " ".join(token.text.split())
        shown = text if len(text) <= 80 else f"{text[:77]}..."
        yield Problem(
            path,
            token.line,
            f"{shown!r} keeps the api from reusing compiled SQL with a date bound: "
            "every page read compiles each query again",
            codes.SEMANTIC_SQL_NOT_KEPT,
            "definition",
            shown,
            RULE,
            SUGGESTION,
            severity="warning",
        )
        return
