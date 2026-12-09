"""`mb help components`, written from packages/kit/components.yml, and
`mb kit components --json`, its machine form with the project's variants."""

import json
import runpy
from pathlib import Path

import pytest
from brand_support import STACK, make_project, run

from metrics_book import help_topics
from metrics_book.kit.block import css, version
from metrics_book.kit.components import components, topic

ROOT = Path(__file__).resolve().parents[4]
SCRIPT = ROOT / "apps/cli/scripts/sync_components_topic.py"


def test_the_components_topic_is_what_the_script_writes() -> None:
    written = (Path(help_topics.__file__).with_name("components.md")).read_text()
    assert written == topic(), (
        "run: uv run python apps/cli/scripts/sync_components_topic.py"
    )
    assert "components" in help_topics.names()


def test_the_script_refuses_a_topic_that_differs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    script = runpy.run_path(str(SCRIPT))
    stale = tmp_path / "components.md"
    stale.write_text(topic().replace("mb-kpi", "mb-tile"))
    main = script["main"]
    main.__globals__["DESTINATION"] = stale
    monkeypatch.setattr("sys.argv", ["sync_components_topic.py", "--check"])
    assert main() == 1
    assert "differs" in capsys.readouterr().out
    monkeypatch.setattr("sys.argv", ["sync_components_topic.py"])
    assert main() == 0
    assert stale.read_text() == topic()


def test_thirteen_components_each_with_markup_kit_css_draws() -> None:
    found = components()
    assert len(found) == 13
    for each in found:
        assert f".{each['class']}" in css()
        assert f'class="{each["class"]}' in each["markup"]


def test_kit_components_gives_the_projects_chosen_variants(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    look = (
        "brand:\n  density: compact\n  radius:\n    card: 4\n"
        "  components:\n    kpi_tiles:\n      layout: joined\n"
        "    segmented:\n      style: pills\n"
        "    section_titles:\n      numbered: true\n"
    )
    monkeypatch.chdir(make_project(tmp_path / "acme", stack=STACK + look))
    code, output = run("kit", "components", "--json")
    result = json.loads(output)

    assert code == 0 and result["ok"]
    assert result["kit"] == version()
    by_name = {each["name"]: each for each in result["components"]}
    assert len(by_name) == 13
    kpi = by_name["kpi"]
    assert kpi["variants"][0]["chosen"] == "joined"
    assert 'data-layout="joined"' in kpi["markup"]
    assert by_name["segmented"]["variants"][0]["chosen"] == "pills"
    assert 'data-numbered="true"' in by_name["section-title"]["markup"]
    card = {v["token"]: v["chosen"] for v in by_name["card"]["variants"]}
    assert card == {"--mb-radius-card": "4px", "--mb-shadow-card": "none"}
    assert by_name["table"]["variants"][0]["chosen"] == "32px"


def test_kit_components_outside_a_project_is_refused_with_its_fix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    code, output = run("kit", "components", "--json")
    result = json.loads(output)
    assert code == 2
    assert result["refusals"][0]["code"] == "project.unusable"
    assert result["refusals"][0]["suggestion"]
