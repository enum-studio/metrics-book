"""What a drawing is promised: the contract `mb blocks list` states."""

import json
import re
from pathlib import Path

from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands.blocks import DRAWING_CONTRACT, METRIC_FIGURES

REPO = Path(__file__).resolve().parents[4]


def blocks() -> dict[str, dict]:
    result = CliRunner().invoke(app, ["blocks", "list", "--json"])
    assert result.exit_code == 0, result.output
    return {each["name"]: each for each in json.loads(result.output)["blocks"]}


def web(path: str) -> str:
    return (REPO / path).read_text()


def between(text: str, start: str, end: str) -> str:
    assert text.count(start) == 1, start
    return text.split(start)[1].split(end)[0]


def test_a_table_lists_what_its_drawing_reads() -> None:
    """Each name is read from the web app's own code, which hands it over."""
    drawing = blocks()["table"]["drawing"]
    assert drawing["contract"] == DRAWING_CONTRACT
    assert drawing["keeps_block"] is True
    assert "mb.onData(draw)" in drawing["listens"]
    table = web("apps/web/src/pages/blocks/table/index.tsx")
    bridge = web("apps/web/src/pages/blocks/custom/bridge.ts")

    given = between(table, "const data = {\n", "\n          };")
    built = set(re.findall(r"^ {12}(\w+):", given, re.M)) | {"parts", "partsBy"}
    # A key set to undefined is taken out of the answer, not handed over.
    built -= set(re.findall(r"^ {12}(\w+): undefined,", given, re.M))
    assert "parts, partsBy:" in given
    assert built >= {"rows", "columns", "totals", "withheld", "csv"}
    answer = between(
        web("apps/web/src/pages/blocks/table/data.ts"),
        "export type TableAnswer = {\n",
        "\n};",
    )
    answered = set(re.findall(r"^  (\w+)\??:", answer, re.M))
    assert built <= set(drawing["data"]) <= built | answered
    assert {"key", "formats", "tags"} <= set(drawing["data"])

    # The choices it holds, and those it offers.
    choices = set(re.findall(r"\b(?:chosen|offered)\.(\w+) =", table))
    first = between(table, "const chosen: Record<string, unknown> = {\n", "};")
    choices |= set(re.findall(r"^ +(\w+)(?::|,)", first, re.M))
    assert set(drawing["choices"]) == choices

    # What the block carries beside the data, at the start and later.
    settings = between(bridge, "const settings = JSON.stringify({\n", "})")
    carried = set(re.findall(r"^ {4}(\w+)(?::|,)", settings, re.M))
    carried |= set(re.findall(r"block\.(\w+) = update\.", bridge))
    assert set(drawing["block"]) == carried - {"data", "actions"}

    kind = between(
        web("packages/charts/src/page-queries.ts"),
        "export function numberKind(",
        "\n}\n",
    )
    returned = set(re.findall(r"^ {4}(\w+):", kind, re.M))
    described = between(table, "const describedColumn = ", "\n          };")
    described_keys = set(re.findall(r"^ {14,16}(\w+):", described, re.M))
    assert set(drawing["column_fields"]) == (
        {"name", "kind", "heading", "field", "role"} | returned | described_keys
    )

    offered = between(bridge, "context.window.mb = Object.freeze({", "})")
    calls = set(re.findall(r"(?:^|, )(\w+)(?=,|$| )", offered)) - {"actions"}
    listed = {re.split(r"[.(]", call)[1] for call in drawing["frame_calls"]}
    named = {"valueName", "valueOrder", "valueTone"}
    assert listed == calls | named
    assert all(call in web("apps/web/src/reports/value-names.ts") for call in named)


def test_a_block_without_draw_lists_no_drawing() -> None:
    assert "drawing" not in blocks()["waterfall"]
    assert blocks()["pivot"]["drawing"] == {
        "contract": DRAWING_CONTRACT,
        "keeps_block": False,
        "metric_figures": METRIC_FIGURES,
    }


def test_the_contract_is_the_web_apps_version() -> None:
    source = (REPO / "apps/web/src/pages/blocks/drawn-marks.ts").read_text()
    assert re.search(rf'DRAWING_CONTRACT = "{re.escape(DRAWING_CONTRACT)}"', source)


def test_every_drawing_is_promised_the_meaning_of_its_metrics() -> None:
    """The fields stated are the ones the web app hands over, from its own types."""
    every = blocks()
    for name in ("table", "pivot", "kpi_tiles", "trend", "custom"):
        assert "drawing" in every[name], name
        assert every[name]["drawing"]["metric_figures"] == METRIC_FIGURES
    # A custom block is told of the metrics it names and of no others: no
    # promise that a dataset it lists is described whole.
    assert "datasets" not in every["custom"]["drawing"]
    for text in (json.dumps(every["custom"]["drawing"]), json.dumps(METRIC_FIGURES)):
        assert "every metric of" not in text
        assert "listed datasets" not in text
    marks = web("apps/web/src/pages/blocks/drawn-marks.ts")
    figure = between(marks, "export type MetricFigure = {\n", "\n};")
    handed = set(re.findall(r"^  (\w+):", figure, re.M))
    assert set(METRIC_FIGURES["fields"]) == handed
    # Never the definition itself: neither the page read's answer nor the
    # figure a drawing is built from carries these.
    shapes = web("apps/api/src/services/catalog-shapes.ts")
    told = between(shapes, "export const drawnMetric = z.object({", "\n});")
    source = web("apps/web/src/pages/blocks/custom/metric-figures.ts")
    built = between(source, "export function figuresOfDrawn(", "\n}\n")
    for withheld in ("aql", "formula", "owner", "policy_tags"):
        assert withheld not in told
        assert withheld not in built
