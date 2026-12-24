"""`mb help styles` is written from the lists the check reads, and `mb styles`
says what a project's own classes are and where they stand."""

import json
import shutil
from pathlib import Path

import pytest
from typer.testing import CliRunner

import metrics_book.help_topics as topics
from metrics_book.cli import app
from metrics_book.project.styles_topic import topic


def test_the_topic_is_written_from_the_lists() -> None:
    written = Path(topics.__path__[0]) / "styles.md"
    assert written.read_text() == topic(), (
        "Run uv run python apps/cli/scripts/sync_styles_topic.py"
    )


def test_mb_styles_lists_each_class_and_its_use(
    repo_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "shop"
    shutil.copytree(
        repo_root / "examples/ecommerce",
        root,
        ignore=shutil.ignore_patterns(".metrics_book", "target", "node_modules"),
    )
    monkeypatch.chdir(root)
    none = CliRunner().invoke(app, ["styles", "--json"])
    assert none.exit_code == 0, none.output

    (root / "styles.css").write_text(
        ".panel .mb-kpi-value { font-size: var(--mb-type-title); }\n"
    )
    (root / "layouts").mkdir(exist_ok=True)
    (root / "layouts/own.yml").write_text(
        "extends: standard\nsettings: {title: {class: panel}}\n"
    )
    result = CliRunner().invoke(app, ["styles", "--json"])
    assert result.exit_code == 0, result.output
    said = json.loads(result.stdout)
    assert said["classes"] == [
        {
            "name": "panel",
            "line": 1,
            "used_by": ["layouts/own.yml:settings.title.class"],
        }
    ]
    assert [note["code"] for note in said["notes"]] == ["styles.overrides_kit"]
