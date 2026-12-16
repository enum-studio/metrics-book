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
    "What an agent should know stands in a description that agents and people both "
    "read. Nothing reads ai_context"
)
# Where the note belongs, by what carries it: agents never see a measure, and see
# the first sentence alone of a model's description.
SUGGESTIONS = {
    "metric": "Remove it and write the note in the metric's description: "
    "**Not the same as:** for which metric to use instead, **Not for:** for what it "
    "cannot answer, **Caveats:** for how not to misread it",
    "measure": "Remove it and write the note in the description of the metric that "
    "uses the measure: agents never see a measure",
    "model": "Remove it and write the note in the description of the dataset or the "
    "dimension it is about: agents see only the first sentence of a model's",
}
# Other datasets with the same model see such a dimension, so it gives them no more.
DATASET_DIMENSION = (
    "Remove it and write the note in the dataset's description, or in the first "
    "sentence of this one: agents see only that of a dimension a dataset declares"
)
IN_DESCRIPTION = "Remove it and write the note in the description"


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
                _suggestion(holder),
                name=_name(holder) if holder else None,
                severity="warning",
            )


def _suggestion(holder: AmlBlock | AmlField | None) -> str:
    if holder is None:
        return IN_DESCRIPTION
    if isinstance(holder, AmlField) and holder.kind == "dimension" and holder.model:
        return DATASET_DIMENSION
    return SUGGESTIONS.get(holder.kind, IN_DESCRIPTION)


def _holder(blocks: Sequence[AmlBlock], line: int) -> AmlBlock | AmlField | None:
    """The innermost block or field written around a line."""
    # Fields first, so that one written on its block's own line wins.
    items: list[AmlBlock | AmlField] = [f for block in blocks for f in block.fields]
    items += blocks
    return max(
        (item for item in items if item.start_line <= line <= item.end_line),
        key=lambda item: item.start_line,
        default=None,
    )


def _name(holder: AmlBlock | AmlField) -> str:
    return (
        f"{holder.owner}.{holder.name}" if isinstance(holder, AmlField) else holder.name
    )
