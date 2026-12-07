"""`mb kit components` writes the project's variants into markup an agent copies
into a report, so the markup only ever carries a value components.yml declares: a
hand-edited stack.yml cannot put its own text there (design kit, Security)."""

import json
from pathlib import Path

import pytest
from brand_support import STACK, make_project, run

from metrics_book.kit.components import components

HOSTILE = ['"><script>alert(1)</script>', 'joined" onclick="x', "joined\nfoo", "'"]


@pytest.mark.parametrize("value", HOSTILE)
def test_a_look_value_outside_the_manifest_never_reaches_the_markup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    look = (
        "brand:\n  components:\n    kpi_tiles:\n"
        f"      layout: {json.dumps(value)}\n"
        f"    segmented:\n      style: {json.dumps(value)}\n"
        f"    page:\n      inset: {json.dumps(value)}\n"
    )
    monkeypatch.chdir(make_project(tmp_path / "acme", stack=STACK + look))
    code, output = run("kit", "components", "--json")
    result = json.loads(output)

    assert code == 0 and result["ok"]
    declared = {each["name"]: each for each in components()}
    for each in result["components"]:
        assert value not in each["markup"]
        assert "<script" not in each["markup"]
        for variant in each["variants"]:
            if "attribute" not in variant or variant["setting"].endswith("numbered"):
                continue
            values = [str(v).lower() for v in variant["values"]]
            assert variant["chosen"] in values
            assert variant["chosen_is_default"] is True
            assert "not one of" in variant["note"]
        original = declared[each["name"]]["markup"]
        assert each["markup"].count('"') == original.count('"')
        assert each["markup"].count("\n") == original.count("\n")


def test_a_declared_look_value_is_written_and_not_marked_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    look = "brand:\n  components:\n    kpi_tiles:\n      layout: joined\n"
    monkeypatch.chdir(make_project(tmp_path / "acme", stack=STACK + look))
    code, output = run("kit", "components", "--json")
    [kpi] = [c for c in json.loads(output)["components"] if c["name"] == "kpi"]
    assert code == 0
    assert kpi["variants"][0]["chosen"] == "joined"
    assert "chosen_is_default" not in kpi["variants"][0]
