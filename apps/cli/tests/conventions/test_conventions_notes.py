"""A conventions check that passes can still tell the agent something."""

import json
from pathlib import Path

import testkit
from conventions_support import run_check

from metrics_book.conventions import GENERATED
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.render import render


def test_the_check_prints_a_note_and_still_passes(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "conventions_notes")
    (root / "conventions.yml").write_text(
        "format: 1\nmodels:\n  prefixes:\n    marts: [mart_]\n"
    )
    loaded = load_conventions(root)
    assert loaded is not None
    (root / GENERATED).write_text(render(loaded))
    result = run_check(root)
    assert (result.returncode, result.stderr) == (0, "")
    (note,) = [json.loads(line) for line in result.stdout.splitlines()]
    assert (note["code"], note["field"]) == (
        "conventions.fact_prefix_unknown",
        "conventions.yml:models.date_ordered_prefixes",
    )
    assert "models.date_ordered_prefixes" in note["suggestion"]
