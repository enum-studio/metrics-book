"""A warning for anfra's `ai_context`, which no one reads.

anfra accepts the property and returns it nowhere, and the catalog does not read
it (docs/decisions/catalog.md, Agents read the same documentation as people). A
note written there would be lost without a word, so the warning names the part of
the description that agents and people both see.
"""

from collections.abc import Iterator, Sequence
from itertools import pairwise
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, tokenize
from metrics_book.semantic_rules.rules import Problem

PROPERTY = "ai_context"
RULE = (
    "What an agent should know stands in the description, where people read it too. "
    "Nothing reads ai_context"
)


def ai_context_warnings(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> Iterator[Problem]:
    """Each `ai_context` a block or field sets. A warning: `mb check` shows it and
    still passes."""
    for path in dict.fromkeys(block.path for block in blocks):
        own = [block for block in blocks if block.path == path]
        for word, colon in pairwise(tokenize(path.read_text(), path)):
            if (word.kind, word.text, colon.kind) != ("word", PROPERTY, ":"):
                continue
            holder = _holder(own, word.line)
            metric = holder is not None and holder.kind == "metric"
            yield Problem(
                path,
                word.line,
                f"{holder.kind} {holder.name}: {PROPERTY} reaches no agent"
                if holder
                else f"{PROPERTY} reaches no agent",
                codes.SEMANTIC_AI_CONTEXT_UNREAD,
                PROPERTY,
                None,
                RULE,
                "Remove it and write the note in the metric's description: "
                "**Not the same as:** for which metric to use instead, "
                "**Not for:** for what it cannot answer, **Caveats:** for how not "
                "to misread it"
                if metric
                else "Remove it and write the note in the description",
                name=_name(holder) if holder else None,
                severity="warning",
            )


def _holder(blocks: Sequence[AmlBlock], line: int) -> AmlBlock | AmlField | None:
    """The innermost block or field written around a line."""
    items: list[AmlBlock | AmlField] = [*blocks]
    items += [field for block in blocks for field in block.fields]
    return max(
        (item for item in items if item.start_line <= line <= item.end_line),
        key=lambda item: item.start_line,
        default=None,
    )


def _name(holder: AmlBlock | AmlField) -> str:
    return (
        f"{holder.owner}.{holder.name}" if isinstance(holder, AmlField) else holder.name
    )
