"""Inspect the built-in block catalog shipped in the page schema."""

from typing import Any

import typer

from metrics_book.commands import JsonOption
from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project.pages import block_catalog

# The version of what a drawing reads and may ask for. It only grows. The web
# app's `DRAWING_CONTRACT` (blocks/drawn-marks.ts) is the same string, which a
# test holds equal.
DRAWING_CONTRACT = "1.2"

# What a table's drawing reads, beside the block's own frame. A column's
# fields are given once, worked out in the table, so a script never guesses.
TABLE_DRAWING = {
    "keeps_block": True,
    "listens": "a script that calls mb.onData(draw) keeps the table's switches, "
    "sort control, search, notes, Total row and row count around it, with "
    "the rows, chosen and choices below. One that does not gets the download, "
    "the page's hint and the large view alone: its rows come in no set order, "
    "chosen and choices are empty, mb.choose refuses, a withheld "
    "column refuses the drawing, and it is started again for each new answer",
    "data": {
        "key": "the name the rows hold their own key under, which open takes",
        "rows": "every row the table lists, in the order it shows them",
        "columns": "each column, in order; see column_fields",
        "totals": "the Total row, where the table has one",
        "withheld": "columns left out because the reader may not see them",
        "csv": "a link to the rows' file",
        "formats": "each metric column's number format, by column name",
        "types": "each column's semantic type (text, number, date, datetime or "
        "truefalse), by column name",
        "tags": "each metric column's catalog tags, by column name",
        "parts": "each open row's parts, by the row's key; a row whose parts "
        "are still read is not there yet",
        "partsBy": "the field the parts are split by",
    },
    "block": {
        "chosen": "the reader's choices, by the names in choices",
        "choices": "the values each choice takes, where they are a list",
        "pending": "true while a newer answer is read; data is the last one",
        "filters": "the filters data was read under",
        "inputs": "the table's inputs from the page file",
        "contract": "the version of all this, also mb.contract",
    },
    "column_fields": {
        "name": "the key the rows hold the column's cells under",
        "kind": "dimension, metric, change or record",
        "heading": "the name the table writes above the column",
        "full_name": "the governed name in full, for hover",
        "format": "a metric's number format, or null",
        "tags": "a metric's catalog tags",
        "unit": "a metric's unit: count, quantity, money, rate, ... or null",
        "rollup": "how it adds up over rows: sum, ratio, average, last, ...",
        "direction": "higher_is_better, lower_is_better, or null",
        "adds_up": "true for a count, quantity or amount whose groups add to "
        "the whole; false for a rate, share, average or per-unit figure, "
        "which is compared across groups and never added",
        "field": "a dimension column's model.field",
    },
    "choices": {
        "split": "the grouping of the rows, where the table has several",
        "segment": "the table's segment",
        "sort": "the column the rows are ordered by",
        "direction": "asc or desc",
        "open": "the rows opened to show their parts, by key; choosing one "
        "opens or closes it",
        "openAll": "true or false: every row open",
        "search": "the words in the table's search box: read only",
    },
    "frame_calls": [
        "mb.choose(name, value)",
        "mb.fit()",
        "mb.onData(draw)",
        "mb.format(value, name, short)",
        "mb.meaning(name)",
        "mb.valueName(value, field)",
        "mb.action(name, body)",
        "mb.open(key, page)",
        "mb.records(type, keys)",
        "mb.recordList(type, filter)",
        "mb.csv(rows)",
    ],
}

app = typer.Typer(
    help="Inspect built-in page blocks and their inputs.", no_args_is_help=True
)


def drawing(name: str, schema: dict[str, Any]) -> dict[str, Any]:
    """What a block with `draw` hands its script: the contract it follows."""
    if name == "table":
        return {"contract": DRAWING_CONTRACT, **TABLE_DRAWING}
    return {"contract": DRAWING_CONTRACT, "keeps_block": False}


@app.command("list")
@refusing("blocks list", (codes.FILESYSTEM,))
def list_blocks(json_output: JsonOption = False) -> None:
    """List every built-in block with its inputs schema and example.

    Example: mb blocks list --json
    """
    blocks = [
        {
            "name": name,
            "description": schema["description"],
            "inputs": schema,
            "example": schema["examples"][0],
            **(
                {"drawing": drawing(name, schema)}
                if "draw" in schema.get("properties", {})
                else {}
            ),
        }
        for name, schema in block_catalog().items()
    ]
    emit(
        "blocks list",
        Result(details={"blocks": blocks}),
        json_output=json_output,
        text="\n".join(f"{b['name']}: {b['description']}" for b in blocks),
    )
