"""The renderer opens a page at the address the api counted before queueing it."""

import json
from pathlib import Path

from metrics_book_runner.jobs.report_previews import page_address

EXAMPLE = (
    Path(__file__).resolve().parents[4]
    / "apps/api/src/services/page-export-address.example.json"
)


def test_an_export_is_drawn_at_the_address_the_api_counts() -> None:
    # The api's page-export-address.test.ts holds its count to the same example.
    example = json.loads(EXAMPLE.read_text(encoding="utf-8"))
    assert (
        page_address(
            "page",
            example["path"],
            example["theme"],
            example["export"],
            example["filters"],
        )
        == example["address"]
    )


def test_a_picture_names_its_filters_only_when_it_has_some() -> None:
    assert (
        page_address("report", "sales/a", "dark", "png", None)
        == "/report-preview?path=sales%2Fa&theme=dark"
    )
    assert page_address("page", "a", "light", "png", {"x": ["1", "2"]}) == (
        "/page-preview?path=a&theme=light&filters=%7B%22x%22%3A+%5B%221%22%2C+%222%22%5D%7D"
    )


def test_a_block_picture_is_drawn_at_its_export_address_with_its_block_last() -> None:
    # The api's page-export-address.test.ts counts the same address.
    assert page_address("page", "a", "light", "png", {}, "0.1", 560) == (
        "/page-preview?path=a&theme=light&export=png&filters=%7B%7D&block=0.1&width=560"
    )
