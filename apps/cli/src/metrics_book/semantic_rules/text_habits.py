"""Warnings for metric texts that pass every rule and still read badly.

Each is a habit of texts that `mb upgrade` moved into the sections by rule, or
that an agent wrote quickly. The sections already say what these words say."""

import re
from collections.abc import Iterator, Sequence
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, metric_references
from metrics_book.semantic_rules.links import METRIC_LINK
from metrics_book.semantic_rules.rules import (
    INSTEAD_LINE,
    Problem,
    metric_links,
    metric_sections,
)

USE_IT_TO = re.compile(
    r"(?:[-*+] )?use (?:it|this(?: metric)?) (?:to|for|when)\b", re.I
)
NOT_FOR = re.compile(r"(?:\*\*)?not for\b", re.I)
# With the colon: "Not for VAT returns. They need ..." is a sentence and stays.
NOT_FOR_ITEM = re.compile(r"\s*(?:[-*+] )?(?:\*\*)?not for(?:\*\*)?:", re.I)


def text_habit_warnings(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> Iterator[Problem]:
    """A warning: `mb check` shows it and still passes."""
    metrics = [f for block in blocks for f in block.fields if f.kind == "metric"]
    # A metric of a model may stand in several datasets, so it is never outside one.
    datasets = {block.name for block in blocks if block.kind == "dataset"}
    owners = {m.name: m.owner for m in metrics if m.owner in datasets}
    for metric in metrics:
        # A project's own section of the same name keeps its own form.
        sections = {
            label: text
            for label, text in metric_sections(metric.description or "").items()
            if label not in conventions.metric_labels
        }
        yield from _wording(metric, sections)
        if metric.owner in datasets:
            yield from _formula(metric, sections.get("Formula", ""), owners)


def _wording(metric: AmlField, sections: dict[str, str]) -> Iterator[Problem]:
    question = sections.get("Question", "")
    if USE_IT_TO.match(question):
        yield _problem(
            metric,
            codes.SEMANTIC_SECTION_WORDING,
            "Question",
            question,
            "**Question:** is the question the metric answers, as a person asks it",
            'Write a question, such as "How much did we sell?"',
        )
    for line in sections.get("Use instead", "").splitlines():
        match = INSTEAD_LINE.fullmatch(line.strip())
        if match and (
            NOT_FOR.match(match[2]) or match[1] in METRIC_LINK.findall(match[2])
        ):
            yield _problem(
                metric,
                codes.SEMANTIC_SECTION_WORDING,
                "Use instead",
                line.strip(),
                "A Use instead line says what the other metric shows, "
                'without "Not for" or a second link to it',
                f"- [[{match[1]}]]: say in a few words what it shows",
            )
    for line in sections.get("Watch out", "").splitlines():
        if NOT_FOR_ITEM.match(line):
            yield _problem(
                metric,
                codes.SEMANTIC_SECTION_WORDING,
                "Watch out",
                line.strip(),
                "A Watch out item opens with how the number misleads, "
                'not with "Not for:"',
                "Say how it misleads and why, or name the metric to read in "
                "**Use instead:**",
            )


def _formula(
    metric: AmlField, formula: str, owners: dict[str, str]
) -> Iterator[Problem]:
    # A metric the AQL names must be linked, whatever its dataset.
    needed = metric_references(metric.definition or "", set(owners))
    outside = sorted(
        key
        for key in metric_links(formula) - needed
        if owners.get(key, metric.owner) != metric.owner
    )
    if outside:
        links = ", ".join(f"[[{key}]]" for key in outside)
        yield _problem(
            metric,
            codes.SEMANTIC_FORMULA_OTHER_DATASET,
            "Formula",
            outside,
            "A reader who may not see a metric that Formula links loses Formula "
            "and AQL, so it links another dataset's metric only where the AQL "
            "names it",
            f"Write {links} in plain words",
        )


def _problem(
    metric: AmlField, code: str, section: str, value: object, rule: str, suggestion: str
) -> Problem:
    return Problem(
        metric.path,
        metric.start_line,
        f"metric {metric.name}: {rule}",
        code,
        f"description.{section}",
        value,
        rule,
        suggestion,
        name=f"{metric.owner}.{metric.name}",
        severity="warning",
    )
