"""A new block of Ask AI is one a page file can hold
(docs/specs/2026-12-23-ask-in-search.md, decision 6).

The api builds the block in the form of the built catalog and hands a person
its YAML. The page rules are not in the api, so this holds the two together:
every kind over every metric and declared split of the sample shop, written as
a page, passes the page rules and builds to the very block the api made.
"""

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import yaml

from metrics_book.page_catalog import page_catalog_json

REPO = Path(__file__).resolve().parents[4]
SHOP = REPO / "templates/ecommerce"


def as_a_page_has_it(block: dict[str, Any]) -> dict[str, Any]:
    """A title longer than a page file takes is left out of the YAML."""
    [(kind, inputs)] = block.items()
    if len(inputs["title"]) <= 32:
        return block
    return {kind: {key: value for key, value in inputs.items() if key != "title"}}


def test_every_new_block_is_one_a_page_file_holds(tmp_path: Path) -> None:
    made = json.loads(
        subprocess.run(
            ["pnpm", "exec", "tsx", "test/ask/page-files.ts", str(SHOP)],
            cwd=REPO / "apps/api",
            capture_output=True,
            text=True,
            check=True,
        ).stdout
    )
    assert {kind for each in made for kind in each["block"]} == {
        "kpi_tiles",
        "trend",
        "table",
        "pivot",
    }
    assert any("where:" in each["yaml"] for each in made)
    project = shutil.copytree(SHOP, tmp_path / "shop")
    page = {
        "page": "Asked",
        "sections": [
            {"title": f"Block {at}", "blocks": yaml.safe_load(each["yaml"])}
            for at, each in enumerate(made)
        ],
    }
    (project / "pages/asked.yml").write_text(yaml.safe_dump(page, sort_keys=False))
    # It refuses a page the rules do.
    catalog = json.loads(page_catalog_json(project))
    [built] = [each for each in catalog["pages"] if each["path"] == "asked"]
    differ = []
    for each, section in zip(made, built["sections"], strict=True):
        [block] = section["blocks"]
        [inputs] = block.values()
        # A new block has no export and no file (decision 7), and all of its
        # metrics are of one dataset, which a page's table states apart.
        inputs.pop("exports")
        if inputs.pop("csv", None) is not None:
            dataset = inputs["columns"][0]["dataset"]
            assert inputs.pop("dataset", dataset) == dataset
            for column in inputs["columns"]:
                column.pop("follows_period", None)
        if block != as_a_page_has_it(each["block"]):
            differ.append((each["yaml"], block, each["block"]))
    assert differ == []
