import json
import re
from pathlib import Path

import pytest
import testkit
from templates_support import install, run_templates, small_library, snapshot

from metrics_book.monitoring_config import differing_files, monitoring_content
from metrics_book.monitoring_paths import RUNTIME
from metrics_book.perf.format import format_rules

GENERATED = (
    ".metrics_book/stack/monitoring/rules.yml",
    f"{RUNTIME}/rules.yml",
    f"{RUNTIME}/alerts.yml",
    f"{RUNTIME}/gatus.yml",
)


@pytest.mark.parametrize("command", ["install", "remove"])
def test_template_changes_regenerate_monitoring_in_their_diff(
    tmp_path: Path, command: str
) -> None:
    project = testkit.project(tmp_path / "acme")
    if command == "remove":
        added = install(project)
        assert added.exit_code == 0, added.output
        format_rules(project, write=True)
    budgets = project / "perf/budgets.yml"
    budgets.write_text(budgets.read_text().replace("maximum: 800", "maximum: 900"))
    stack = project / "stack.yml"
    stack.write_text(
        re.sub(
            r"^schedules:\n(?:[ -].*\n)*",
            "schedules: []\n",
            stack.read_text(),
            flags=re.M,
        )
    )
    before = snapshot(project)

    dry = run_templates(command, project, "--dry-run", "--json")

    assert dry.exit_code == 0, dry.output
    assert snapshot(project) == before
    preview = json.loads(dry.stdout)
    for path in GENERATED:
        assert path in preview["changed"]
        assert f"+++ b/{path}" in preview["diff"]
    real = run_templates(command, project, "--json")
    assert real.exit_code == 0, real.output
    assert json.loads(real.stdout)["changed"] == preview["changed"]
    assert not format_rules(project, write=False)[1]
    assert not differing_files(project, project / RUNTIME, monitoring_content(project))


@pytest.mark.parametrize("command", ["install", "remove"])
def test_monitoring_refusal_leaves_the_whole_template_change_unwritten(
    tmp_path: Path, command: str
) -> None:
    project = testkit.project(tmp_path / "acme")
    if command == "remove":
        added = install(project)
        assert added.exit_code == 0, added.output
    runtime = project / RUNTIME
    runtime.rename(runtime.with_name("previous_runtime"))
    runtime.mkdir()
    (runtime / "alerts.yml").symlink_to(
        runtime.with_name("previous_runtime") / "alerts.yml"
    )
    before = snapshot(project)

    result = run_templates(command, project, "--json")

    assert result.exit_code == 1, result.output
    assert "symlink" in json.loads(result.stdout)["refusals"][0]["rule"]
    assert snapshot(project) == before


@pytest.mark.parametrize("command", ["install", "remove"])
def test_template_changes_repair_generated_executable_modes(
    tmp_path: Path, command: str
) -> None:
    project = testkit.project(tmp_path / "acme")
    if command == "remove":
        added = install(project)
        assert added.exit_code == 0, added.output
    script = project / RUNTIME / "alertmanager-entrypoint.sh"
    script.chmod(0o644)

    dry = run_templates(command, project, "--dry-run", "--json")

    assert dry.exit_code == 0, dry.output
    assert "new mode 100755" in json.loads(dry.stdout)["diff"]
    assert script.stat().st_mode & 0o777 == 0o644
    real = run_templates(command, project, "--json")
    assert real.exit_code == 0, real.output
    assert script.stat().st_mode & 0o777 == 0o755


def test_template_upgrades_preserve_hard_links(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    template = small_library(tmp_path, monkeypatch, {"a.py": "old\n"})
    project = testkit.project(tmp_path / "acme")
    assert install(project).exit_code == 0
    target = project / "pipelines/pkg/a.py"
    alias = project / "alias.py"
    alias.hardlink_to(target)
    (template / "sample_data/pkg/a.py").write_text("new\n")

    result = install(project)

    assert result.exit_code == 0, result.output
    assert target.read_text() == alias.read_text() == "new\n"
    assert target.samefile(alias)
