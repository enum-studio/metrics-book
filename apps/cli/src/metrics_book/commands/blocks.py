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
DRAWING_CONTRACT = "1.10"

# What every drawing, whatever its block, may read of the metrics it uses. It
# is the semantic layer's own definition, in the words a table column reads,
# sent with the page's own read for the reader looking: nothing is declared
# again in the page file, and nothing is asked for.
METRIC_FIGURES = {
    "asked": "mb.metric(name) answers a metric's own description, by "
    "`dataset.metric`, or by `metric` alone when only one of the block's "
    "metrics has that name, for the metrics the block names (a custom block, "
    "or a drawn table, in its `metrics: [dataset.metric, ...]` key, at most 30; "
    "a table also names its metric columns; one that names none is told of "
    "none) that the reader may see. "
    "It reads what the page read already described, so it asks for nothing and "
    "costs no request",
    "answers": "undefined for a name that is not a plain metric name, that the "
    "block does not hold, or that the reader may not see (never a reason); an "
    "error for a bare name two datasets share, which says to ask for "
    "`dataset.metric`",
    "then": "mb.format(value, name), mb.meaning(name) and mb.change(name, value, "
    "base) work for the same names. mb.change writes a change as the table "
    "does, in a share of the comparison, or in points for a rate (`as: "
    '"number"` gives the difference), and says better, worse or neither from '
    "the metric's direction tag; a change that rounds to zero is flat. "
    "mb.metricName(element, name) makes an element the metric's name as every "
    "name in the app is: pointing or the keyboard's focus shows the metric's "
    "governed name and first sentence in the page's own box under the name; "
    "a press, a tap or Enter opens the page's card "
    "with the way to the metric's page and the focus in it, only on the "
    "reader's own press in that drawing, so a script's own events open "
    "nothing. Name an element with no role of its own (a span inside a th or "
    "td, not the cell): on a th, td or another element with a role of its own it "
    "throws a TypeError, so a script that is not sure wraps the call in "
    "try/catch or its whole drawing stops. It answers true for a metric of the "
    "block and false for any other name or one that is not clear. "
    "await mb.rows(name, groups, days) opens the rows behind a "
    "number on the reader's own press, for the page's filters and, for a "
    "number of one group, `groups` as up to three `{field, value}`, and "
    "`days` as `{from, to}` for a number that is not the page's period; "
    "it answers false where the page cannot name exactly that number "
    "(a figure the block limits with its own `where`, a `period: false` "
    "drawing with no `days`) or cannot open rows (an export, a preview)",
    "fields": {
        "name": "the governed name, in full, as a table column words it",
        "short_name": "its short name, or null; use `short_name ?? name` where "
        "room is tight",
        "dataset": "the dataset the metric belongs to",
        "text": "the first sentence of its description, empty when it has none",
        "format": "its number format, or null",
        "unit": "count, money, quantity, rate or another unit tag, or null",
        "rollup": "how its figures combine over time and groups, or null",
        "direction": "higher_is_better, lower_is_better, in_band or neutral, or null",
        "adds_up": "true when groups of it add up to the whole",
    },
    "text_is_text": "name, short_name and text are text, never markup: write "
    "them with textContent",
    "never_given": "the formula, the AQL, the owners and the policy tags; a "
    "metric a policy tag withholds from the reader is not described at all",
}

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
    "row_mark": "from 1.10: give the element that draws a row the attribute "
    "data-mb-key with that row's key (row[data.key]), and a right click, the menu "
    "key or a held finger on it opens the table's own row menu; a link, a field "
    "and selected text keep the browser's menu. Give the element tabindex=0 when "
    "nothing in it takes the focus. The page writes every item, and a key that is "
    "none of the table's rows, or that two of them share, opens nothing",
    "data": {
        "key": "the name the rows hold their own key under, which open takes",
        "rows": "every row the table lists, in the order it shows them",
        "columns": "each column, in order; see column_fields",
        "totals": "the Total row, where the table has one",
        "withheld": "columns left out because the reader may not see them",
        "masked": "columns whose values came masked (a hash, a rounded figure), "
        "each with its name and heading: read them as masked, never as real",
        "roles": "the column each role names in the page file, by role: metric, "
        "own, low, high, healthy_low, healthy_high, group, count, small, "
        "small_reason; read a row's cell by data.roles[role], not by the column's name",
        "changes": "one entry for each row, in the rows' order: for each metric "
        "column with a change, its change as mb.change gives it (change, text, "
        "arrow, tone, flat), by the metric column's name. A table never calls "
        "mb.change for each cell: it reads this",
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
        "contract": "the version of all this, also mb.contract: compare it part by "
        "part, as 1.10 comes after 1.9",
    },
    "column_fields": {
        "name": "the key the rows hold the column's cells under",
        "kind": "dimension, metric, change or record; from 1.8 also live, an app's "
        "column, which also has type, unit where declared and live (the app's "
        "label): a row holds no value under its name until the app answers, and "
        "null where the app has none",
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
        "role": "what the page file says the column is to the drawing, when it "
        "says: metric, own, low, high, healthy_low, healthy_high, group, count, "
        "small or small_reason",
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
        "mb.metric(name)",
        "mb.change(name, value, base)",
        "mb.metricName(element, name)",
        "mb.rows(name, groups, days)",
        "mb.tip({title, rows: [{name, value, color}]}, {x, y, touch})",
        "mb.valueName(value, field)",
        "mb.valueOrder(field)",
        "mb.valueTone(value, field)",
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
        return {
            "contract": DRAWING_CONTRACT,
            **TABLE_DRAWING,
            "metric_figures": METRIC_FIGURES,
        }
    return {
        "contract": DRAWING_CONTRACT,
        "keeps_block": False,
        "metric_figures": METRIC_FIGURES,
    }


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
                if "draw" in schema.get("properties", {}) or name == "custom"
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
