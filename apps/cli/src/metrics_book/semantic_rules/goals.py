"""Expose the typed plan reader's refusals through the semantic check."""

import re
from collections.abc import Sequence
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.project.goals import GoalsError, goal_files, load_goal_file
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import read_document


def check_goals(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    findings = []
    for path in goal_files(root.parent):
        try:
            load_goal_file(root.parent, path, blocks=blocks)
        except GoalsError as error:
            findings.extend(_findings(error))
    return findings


def _findings(error: GoalsError) -> list[Problem]:
    document = (
        read_document(error.path, error.path.read_text())
        if error.path.is_file()
        and error.refusals[0].code
        not in (
            codes.GOALS_INVALID,
            codes.GOALS_YEAR_INVALID,
            codes.GOALS_INVALID_TEAM,
            codes.GOALS_UNKNOWN_TEAM,
        )
        else None
    )
    findings = []
    for refusal in error.refusals:
        assert refusal.suggestion is not None
        where: list[str | int] = [
            int(part) if part.isdigit() else part
            for part in re.findall(r"[^.\[\]]+", refusal.field)
        ]
        line = document.problem(where, refusal.rule).line if document else 1
        findings.append(
            Problem(
                error.path,
                line,
                refusal.rule,
                refusal.code,
                refusal.field,
                refusal.value,
                refusal.rule,
                refusal.suggestion,
            )
        )
    return findings
