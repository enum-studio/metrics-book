"""What a drawing is promised: the contract `mb blocks list` states."""

import json
import re
from pathlib import Path

from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands.blocks import DRAWING_CONTRACT, TABLE_DRAWING

REPO = Path(__file__).resolve().parents[4]


def blocks() -> dict[str, dict]:
    result = CliRunner().invoke(app, ["blocks", "list", "--json"])
    assert result.exit_code == 0, result.output
    return {
        each["name"]: each for each in json.loads(result.output)["details"]["blocks"]
    }


def test_a_table_lists_what_its_drawing_reads() -> None:
    drawing = blocks()["table"]["drawing"]
    assert drawing["contract"] == DRAWING_CONTRACT
    assert drawing["keeps_block"] is True
    # A script learns from the list, not from a name, what kind of number a column is.
    for field in (
        "heading",
        "full_name",
        "format",
        "unit",
        "rollup",
        "direction",
        "adds_up",
    ):
        assert field in drawing["column_fields"]
    assert "mb.format(value, name, short)" in drawing["frame_calls"]
    assert drawing == {"contract": DRAWING_CONTRACT, **TABLE_DRAWING}


def test_a_block_without_draw_lists_no_drawing() -> None:
    assert "drawing" not in blocks()["waterfall"]
    assert blocks()["pivot"]["drawing"] == {
        "contract": DRAWING_CONTRACT,
        "keeps_block": False,
    }


def test_the_contract_is_the_web_apps_version() -> None:
    source = (REPO / "apps/web/src/pages/blocks/drawn-marks.ts").read_text()
    assert re.search(rf'DRAWING_CONTRACT = "{re.escape(DRAWING_CONTRACT)}"', source)
