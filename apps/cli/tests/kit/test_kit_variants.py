"""kit.variant.stale: a kit component's `data-` variant attribute in a report that
differs from the project's look is a warning with the look's value, never a
refusal (design kit, K3; rule 16)."""

import json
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
