"""The fixed questions that search is measured on still point at blocks the sample
shop has: a page that moves a block moves it here too."""

import json
from pathlib import Path

import yaml

ROOT = Path(__file__).parents[4]
QUESTIONS = ROOT / "apps/api/test/search-questions.json"
PAGES = ROOT / "templates/ecommerce/pages"


def test_each_answering_block_is_on_the_sample_shop() -> None:
    questions = json.loads(QUESTIONS.read_text())["questions"]
    assert len(questions) == 30
    assert sum(bool(each["answered_by"]) for each in questions) == 16
    for question in questions:
        for block in question["answered_by"]:
            page = yaml.safe_load((PAGES / f"{block['page']}.yml").read_text())
            section, number = map(int, block["place"].split("."))
            held = page["sections"][section - 1]["blocks"][number - 1]
            assert list(held) == [block["kind"]], (question["question"], block)
