"""Reading time of guides and area pages (spec 2026-11-30 metrics-book-guides, G2).

It is computed, never written. Time is counted in tenths of a second so that
prose at 200 words a minute (3 tenths a word) rounds only once, at the end.
"""

from collections.abc import Callable, Iterator, Mapping, Sequence
from typing import Any

from metrics_book.semantic_rules.aml import AmlBlock, AmlField

BOOK_LIMIT_MINUTES = 11
AREA_LIMIT_MINUTES = 4
DRIVER_CARDS = 6
OTHER_TIER_CARDS = 4
DEFAULT_SHOWN = 3
TIERS = ("north_star", "driver", "guardrail", "diagnostic")
# Seconds a reader spends on one block of this kind.
BLOCK_SECONDS = {
    "equation": 20,
    "bridge": 40,
    "drivers": 40,
    "areas": 60,
    "metric_card": 60,
    "naming": 60,
}
CARD_SECONDS = 10
AREA_QUESTION_SECONDS = 30
AREA_SUM_SECONDS = 20
WORDS_PER_MINUTE = 200


def minutes(tenths: int) -> int:
    """Whole minutes, rounded up."""
    return -(-tenths // 600)


def _area_metrics(blocks: Sequence[AmlBlock], area: str) -> Iterator[AmlField]:
    """Metrics of an area that can sit on a card: no building blocks, no plans."""
    for block in blocks:
        for field in block.fields:
            domains = {
                tag.removeprefix("domain:").split(".")[0]
                for tag in field.tags
                if tag.startswith("domain:")
            }
            if (
                field.kind == "metric"
                and "role:building_block" not in field.tags
                and not field.name.startswith("plan_")
                and area in domains
            ):
                yield field


def area_cards(blocks: Sequence[AmlBlock], area: str) -> int:
    """The cards an area page shows: six drivers and four of each other tier."""
    fields = list(_area_metrics(blocks, area))
    return sum(
        min(
            sum(f"tier:{tier}" in field.tags for field in fields),
            DRIVER_CARDS if tier == "driver" else OTHER_TIER_CARDS,
        )
        for tier in TIERS
    )


def area_minutes(cards: int) -> int:
    seconds = AREA_QUESTION_SECONDS + AREA_SUM_SECONDS + CARD_SECONDS * cards
    return minutes(10 * seconds)


def tenths_to_minutes(tenths: int) -> float:
    """Exact minutes to one decimal, for what a refusal reports."""
    return round(tenths / 600, 1)


def guide_tenths(
    document: Mapping[str, Any], cards_in_area: Callable[[str], int]
) -> int:
    """A page's reading time in tenths of a second, from its sections' blocks.
    `cards_in_area` is the number of metrics a `metrics` block can show for an
    area."""
    tenths = 0
    for section in document.get("sections", []):
        for entry in section.get("blocks", []):
            name, inputs = next(iter(entry.items()))
            if name == "prose":
                tenths += 60 * 10 * len(str(inputs["text"]).split()) // WORDS_PER_MINUTE
            elif name == "metrics":
                shown = inputs.get("show", DEFAULT_SHOWN)
                tenths += 10 * CARD_SECONDS * min(shown, cards_in_area(inputs["area"]))
            else:
                tenths += 10 * BLOCK_SECONDS.get(name, 0)
    return tenths


def guide_minutes(
    document: Mapping[str, Any], cards_in_area: Callable[[str], int]
) -> int:
    """A page's minutes, rounded up, as the catalog stores them."""
    return minutes(guide_tenths(document, cards_in_area))


def metrics_in_area(blocks: Sequence[AmlBlock], area: str) -> int:
    return sum(1 for _ in _area_metrics(blocks, area))
