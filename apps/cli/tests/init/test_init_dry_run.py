import json
from pathlib import Path

from typer.testing import CliRunner

from metrics_book.cli import app


def test_dry_run_lists_and_diffs_every_file_and_makes_no_folder(tmp_path: Path) -> None:
    target = tmp_path / "acme"

    dry = CliRunner().invoke(
        app, ["init", str(target), "--name", "acme", "--dry-run", "--json"]
    )

    document = json.loads(dry.stdout)
    assert (dry.exit_code, document["dry_run"], target.exists()) == (0, True, False)
    assert {"stack.yml", "AGENTS.md"} <= set(document["changed"])
    assert "+++ b/stack.yml" in document["diff"]
    real = CliRunner().invoke(app, ["init", str(target), "--name", "acme", "--json"])
    assert json.loads(real.stdout)["changed"] == document["changed"]


def test_dry_run_still_refuses_a_folder_that_is_not_empty(tmp_path: Path) -> None:
    (tmp_path / "notes.txt").write_text("mine\n")

    dry = CliRunner().invoke(
        app, ["init", str(tmp_path), "--name", "acme", "--dry-run", "--json"]
    )

    assert (dry.exit_code, json.loads(dry.stdout)["refusals"][0]["code"]) == (
        1,
        "init.refused",
    )
    assert [p.name for p in tmp_path.iterdir()] == ["notes.txt"]
