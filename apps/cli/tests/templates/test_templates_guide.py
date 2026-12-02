import json
from pathlib import Path

import pytest
from cli_support import old_shape
from templates_support import small_library
from typer.testing import CliRunner

from metrics_book.cli import app

GUIDE = "# How this template defines things\n\nA metric has one dataset.\n"


def test_real_guide_teaches_source_adapters() -> None:
    repository = Path(__file__).resolve().parents[4]
    text = (repository / "templates/ecommerce/GUIDE.md").read_text()
    adapters = text.split("## Source adapters\n", 1)[1]

    for instruction in (
        "--sample-only",
        "staging_adapters.sql",
        "adapter_id",
        "verified-sources",
    ):
        assert instruction in adapters
    assert "arrives in Phase 11" not in adapters


def guide(*extra: str) -> tuple[int, str]:
    result = CliRunner().invoke(app, ["templates", "guide", "ecommerce", *extra])
    return result.exit_code, result.stdout


def test_guide_prints_the_templates_guide(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(tmp_path, monkeypatch, {}, template_files={"GUIDE.md": GUIDE})

    code, output = guide()

    assert code == 0
    assert output == GUIDE


def test_guide_says_when_the_template_has_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(tmp_path, monkeypatch, {})

    code, output = guide()

    assert code == 0
    assert output == "ecommerce has no GUIDE.md.\n"


def test_guide_json_holds_the_text_or_null(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(tmp_path, monkeypatch, {}, template_files={"GUIDE.md": GUIDE})
    assert old_shape(json.loads(guide("--json")[1])) == {
        "id": "ecommerce",
        "version": 1,
        "description": "A small template.",
        "guide": GUIDE,
    }

    (tmp_path / "library/ecommerce/GUIDE.md").unlink()
    assert json.loads(guide("--json")[1])["guide"] is None
