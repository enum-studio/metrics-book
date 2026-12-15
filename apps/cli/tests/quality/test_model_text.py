"""What a model's description says, and the warning for one that stops at its
grain."""

from pathlib import Path

import pytest

from metrics_book import model_descriptions
from metrics_book.output import codes
from metrics_book.quality.model_text import (
    grain_sentence,
    repeats_grain,
    says_only_the_grain,
    section_text,
)

GRAIN = "One row per booking and night, with the room it was for."
FULL = f"""{GRAIN} Covers every booking since 2021.

**Purpose:** How full the hotel was each night, for staffing and prices.

**How it is worked out:**
1. Each booking becomes a row for every night of the stay.
2. A cancelled night is dropped.

**Leaves out:** Cancelled stays.

**Known limits:** None known.
"""


def test_a_section_ends_where_the_next_begins() -> None:
    assert grain_sentence(FULL) == GRAIN
    assert section_text(FULL, "Purpose").startswith("How full the hotel was")
    assert section_text(FULL, "How it is worked out").endswith("night is dropped.")
    assert section_text(FULL, "Caveats") == ""
    headed = f"### Description\n{GRAIN}\n\n### Purpose\nStaffing.\n\n### Notes\nx"
    assert section_text(headed, "Purpose") == "Staffing."


@pytest.mark.parametrize(
    ("description", "only"),
    [
        (GRAIN, True),
        (f"### Description\n{GRAIN}", True),
        (f"{GRAIN} Each row is one night of a booking, with its room.", True),
        (f"{GRAIN}\n\n**Purpose:** The rooms of each booking per night.", True),
        (f"{GRAIN} Used to plan staffing and to set prices.", False),
        (FULL, False),
        ("", False),
    ],
)
def test_a_description_that_stops_at_its_grain_is_told_from_one_that_goes_on(
    description: str, only: bool
) -> None:
    assert says_only_the_grain(description) is only


def test_a_purpose_in_the_grains_own_words_repeats_it() -> None:
    assert repeats_grain("Bookings by night and room.", GRAIN)
    assert not repeats_grain("How full the hotel was, for staffing.", GRAIN)


def test_mb_check_warns_about_marts_and_intermediates_only(tmp_path: Path) -> None:
    (tmp_path / "dbt_project.yml").write_text("name: p\n")
    files = []
    for layer in ("staging", "intermediate", "marts"):
        folder = tmp_path / "models" / "stays_base" / layer
        folder.mkdir(parents=True)
        file = folder / f"{layer}.yml"
        file.write_text(
            f"models:\n  - name: {layer}_thin\n    description: {GRAIN}\n"
            f"  - name: {layer}_doc\n    description: \"{{{{ doc('x') }}}}\"\n"
            f"  - name: {layer}_none\n"
        )
        files.append(file)
    found = model_descriptions.findings(files)
    assert [(f["field"], f["line"], f["severity"], f["code"]) for f in found] == [
        (
            f"{layer}_thin.description",
            2,
            "warning",
            codes.MODEL_DESCRIPTION_ONLY_GRAIN,
        )
        for layer in ("intermediate", "marts")
    ]
