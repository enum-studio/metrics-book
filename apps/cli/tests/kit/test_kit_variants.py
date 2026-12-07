"""kit.variant.stale: a kit component's `data-` variant attribute in a report that
differs from the project's look is a warning with the look's value, never a
refusal (design kit, K3; rule 16)."""

import json
import time
from pathlib import Path

import pytest
from test_kit_checks import STACK
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.kit.__main__ import main
from metrics_book.kit.variants import check_variants

LOOK = "brand:\n  components:\n    kpi_tiles:\n      layout: joined\n"
REPORT = """\
<!doctype html>
<main class="mb-pane" data-inset="normal">
  <div class='mb-kpi-row big' data-layout="cards">
    <div class="mb-kpi"></div>
  </div>
  <div class="mb-segmented" data-style="joined" role="group"></div>
  <div class="tiles" data-layout="cards"></div>
</main>
"""


@pytest.fixture
def acme(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "stack.yml").write_text(STACK + LOOK)
    (tmp_path / "semantic/apps/sales").mkdir(parents=True)
    (tmp_path / "semantic/apps/sales/flash.html").write_text(REPORT)
    monkeypatch.chdir(tmp_path)
    return tmp_path


def test_a_variant_the_look_does_not_set_warns_with_the_looks_value() -> None:
    settings = {"components": {"kpi_tiles": {"layout": "joined"}}}
    [finding] = check_variants(REPORT, "flash.html", settings)
    assert finding.warning
    assert finding.line == 3
    assert finding.refusal.code == "kit.variant.stale"
    assert finding.refusal.value == "cards"
    assert finding.refusal.suggestion == 'data-layout="joined"'
    # The look's own value passes, and a class that is not the kit's is not read.
    assert check_variants(REPORT.replace("cards", "joined"), "f", settings) == []


def test_mb_kit_check_warns_and_exits_0(acme: Path) -> None:
    result = CliRunner().invoke(app, ["kit", "check", "--json"])
    body = json.loads(result.output)
    assert result.exit_code == 0 and body["ok"]
    [stale] = [w for w in body["warnings"] if w["code"] == "kit.variant.stale"]
    assert stale["suggestion"] == 'data-layout="joined"'
    assert stale["file"] == "semantic/apps/sales/flash.html"


def test_the_check_module_mb_check_runs_warns_too(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert main(["--json", "semantic/apps/sales/flash.html"]) == 0
    codes = [
        json.loads(line)["code"] for line in capsys.readouterr().out.split("\n") if line
    ]
    assert codes == ["kit.variant.stale"]


SETTINGS = {"components": {"kpi_tiles": {"layout": "joined"}}}


@pytest.mark.parametrize(
    "hidden",
    [
        '<!-- <div class="mb-kpi-row" data-layout="cards"></div> -->',
        '<script>const row = `<div class="mb-kpi-row" data-layout="${l}">`;</script>',
        '<script>el.innerHTML = "<div class=\\"mb-kpi-row\\" data-layout=\\"cards\\">";'
        "</script>",
        '<style>/* <div class="mb-kpi-row" data-layout="cards"> */</style>',
        '<div class="mb-kpi-row" data-layout="${layout}"></div>',
        '<div class="mb-kpi-row" data-layout=""></div>',
    ],
)
def test_comments_script_style_and_built_values_are_not_read(hidden: str) -> None:
    text = f"<!doctype html>\n{hidden}\n"
    assert check_variants(text, "flash.html", SETTINGS) == []


def test_line_numbers_survive_what_is_blanked() -> None:
    text = (
        "<!doctype html>\n<!-- one\ntwo -->\n<script>\nlet a = 1;\n</script>\n"
        '<div class="mb-kpi-row" data-layout="cards"></div>\n'
    )
    [finding] = check_variants(text, "flash.html", SETTINGS)
    assert finding.line == 7


def _seconds(text: str) -> float:
    """The best of three runs, so a busy machine slows both sizes alike."""
    best = float("inf")
    for _ in range(3):
        start = time.perf_counter()
        check_variants(text, "big.html", SETTINGS)
        best = min(best, time.perf_counter() - start)
    return best


@pytest.mark.parametrize(
    "unit",
    [
        '<div class="mb-kpi-row" data-layout="cards"><p>x</p></div>\n',
        "<div class= a a a\n",
        "<script a\n",
        "<!-- a\n",
    ],
)
def test_a_report_is_read_in_linear_time(unit: str) -> None:
    """Four times the text takes about four times as long, never sixteen: no
    pattern rescans to the end of the file from each tag or opener."""
    small = _seconds(unit * (50_000 // len(unit)))
    large = _seconds(unit * (200_000 // len(unit)))
    assert large < 8 * max(small, 0.002)


def test_every_finding_of_a_large_report_has_its_line() -> None:
    row = '<div class="mb-kpi-row" data-layout="cards"><p>x</p></div>\n'
    found = check_variants(row * 20_000, "big.html", SETTINGS)
    assert len(found) == 20_000
    assert found[-1].line == 20_000
