import json
import shutil
import sys
from difflib import unified_diff
from pathlib import Path

import pytest
import testkit
from cli_support import link_node_packages
from templates_support import install, run_templates
from test_templates_remove_signals import make_signal_project

from metrics_book.checks.runner import subprocess_runner
from metrics_book.formatting import FORMATTERS
from metrics_book.templates.fills import FILLS, read_fills
from metrics_book.templates.lock import read_lock

PRETTIER = next(item.argv for item in FORMATTERS if item.name == "prettier")


@pytest.mark.parametrize("sample_only", [False, True])
def test_removal_formats_known_paths_without_git(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, sample_only: bool
) -> None:
    project = make_signal_project(tmp_path, monkeypatch)
    monkeypatch.setenv("PATH", str(tmp_path / "empty-bin"))
    assert shutil.which("git") is None

    result = run_templates(
        "remove", project, "--json", *(["--sample-only"] if sample_only else [])
    )

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["ok"] is True
    assert not (project / "pipelines/pkg").exists()
    if sample_only:
        assert read_lock(project)["ecommerce"].sample_removed
        assert not read_fills((project / FILLS).read_text())
    else:
        assert not read_lock(project)
        assert not (project / FILLS).exists()


def test_formatter_planning_never_changes_the_process_directory(tmp_path: Path) -> None:
    project = tmp_path / "node"
    project.mkdir()
    (project / "package.json").write_text("{}\n")
    (project / "shell.yml").write_text("groups: []\n")
    script = """
import sys
from pathlib import Path
from metrics_book.formatting import format_plan

def refuse_chdir(event, arguments):
    if event == "os.chdir":
        raise AssertionError("formatter planning changed the process directory")

sys.addaudithook(refuse_chdir)
plans = format_plan(Path(sys.argv[1]), [Path("shell.yml")])
assert [plan.name for plan in plans] == ["prettier"]
"""
    outcome = subprocess_runner(
        (sys.executable, "-I", "-c", script, str(project)), tmp_path
    )
    assert outcome.exit_code == 0, outcome.output + outcome.stderr


def test_removal_preview_uses_the_original_files_prettier_configuration(
    tmp_path: Path, repo_root: Path
) -> None:
    (tmp_path / ".prettierrc.json").write_text('{"tabWidth": 4}\n')
    project = testkit.project(tmp_path / "project")
    link_node_packages(project, repo_root, ["prettier"], repo_root / "node_modules")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    shell.write_text(
        shell.read_text().replace(
            "groups: [", "groups: [{name: Operations, pages: []},", 1
        )
    )
    formatted = subprocess_runner((*PRETTIER, "--write", "--", "shell.yml"), project)
    assert formatted.exit_code == 0, formatted.output + formatted.stderr
    before = shell.read_text()
    preview = run_templates("remove", project, "--dry-run", "--json", "--keep-data")
    assert preview.exit_code == 0, preview.output
    assert shell.read_text() == before
    removed = run_templates("remove", project, "--keep-data")
    assert removed.exit_code == 0, removed.output
    expected = "".join(
        unified_diff(
            before.splitlines(True),
            shell.read_text().splitlines(True),
            fromfile="a/shell.yml",
            tofile="b/shell.yml",
        )
    )
    assert expected in json.loads(preview.stdout)["diff"]
