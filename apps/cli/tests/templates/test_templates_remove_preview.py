import json
import signal
from pathlib import Path

from templates_support import run_templates
from test_templates_remove_signals import interrupt, snapshot
from test_templates_remove_signals import project as project

from metrics_book.project.warehouse_drops import load_drops


def test_preview_after_a_kill_reuses_the_landed_entry_without_writing(
    project: Path,
) -> None:
    assert (
        interrupt(
            project, "kill", "warehouse_drops.yml", "after", "--sample-only"
        ).returncode
        == -signal.SIGKILL
    )
    before = snapshot(project)
    entries = load_drops(project)
    result = run_templates("remove", project, "--sample-only", "--dry-run", "--json")
    assert result.exit_code == 0, result.output
    assert "warehouse_drops.yml" not in json.loads(result.stdout)["changed"]
    assert snapshot(project) == before
    assert run_templates("remove", project, "--sample-only", "--json").exit_code == 0
    assert load_drops(project) == entries


def test_preview_describes_proposed_fills_and_list(project: Path) -> None:
    before = snapshot(project)
    result = run_templates("remove", project, "--sample-only", "--dry-run")
    assert result.exit_code == 0, result.output
    assert "Would remove sample fills" in result.output
    assert "Would add entry" in result.output
    assert "Removed" not in result.output
    assert snapshot(project) == before
