import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
import typer

from metrics_book.checks.access import PROJECT_FILES, check_root
from metrics_book.checks.registry import Invocation, checks_for
from metrics_book.checks.report import report
from metrics_book.checks.runner import run_checks, subprocess_runner
from metrics_book.output import codes


@pytest.mark.parametrize(
    "kind",
    [
        "directory",
        "symlink to directory",
        "symlink outside the project",
        "fifo",
        "link loop",
        "parent is not a directory",
        "dangling stack",
        "internal link",
    ],
)
def test_project_input_types(tmp_path: Path, kind: str) -> None:
    root = testkit.project(tmp_path / "project", "input_probe")
    path = root / "access/assignments.yml"
    original = path.read_text() if path.exists() else "version: 1\n"
    path.unlink(missing_ok=True)
    if kind == "directory":
        path.mkdir()
    elif kind == "symlink to directory":
        path.symlink_to("../terms")
    elif kind == "symlink outside the project":
        outside = tmp_path / "outside.yml"
        outside.write_text("[]\n")
        path.symlink_to(outside)
    elif kind == "fifo":
        os.mkfifo(path)
    elif kind == "link loop":
        path.symlink_to(path.name)
    elif kind == "parent is not a directory":
        shutil.rmtree(root / "access")
        (root / "access").write_text("blocking parent\n")
    elif kind == "dangling stack":
        path.mkdir()
        stack = root / "stack.yml"
        stack.unlink()
        stack.symlink_to("missing.yml")
    else:
        target = root / "terms/assignments.yml"
        target.write_text(original)
        path.symlink_to("../terms/assignments.yml")
    findings = check_root(root)
    if kind == "internal link":
        assert findings == []
    else:
        expected = "directory" if kind == "dangling stack" else kind
        expected_field = "access/assignments.yml"
        if kind == "parent is not a directory":
            expected_field = "access"
        assert any(
            f["field"] == expected_field
            and f["value"] == expected
            and f["code"] == "project.input_type"
            for f in findings
        )


@pytest.mark.parametrize("name", PROJECT_FILES)
def test_plain_check_refuses_file_directories(tmp_path: Path, name: str) -> None:
    root = testkit.project(tmp_path / "project", "input_probe")
    path = root / name
    path.unlink(missing_ok=True)
    path.mkdir()
    result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), "check", "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 1, result.stdout + result.stderr
    assert "Traceback" not in result.stdout + result.stderr
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "project.input_type"
    assert refusal["field"] == name
    assert refusal["suggestion"] == (
        "Move access/assignments.yml itself aside without following links. "
        "Do not recreate it. Use mb access for people's access."
        if name == "access/assignments.yml"
        else "Move the blocking file, directory or link aside, then create regular "
        "project files at the affected paths."
    )


def test_dangling_stack_selects_and_runs_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "input_probe")
    (root / "stack.yml").unlink()
    (root / "stack.yml").symlink_to("missing.yml")
    (root / "access/assignments.yml").unlink(missing_ok=True)
    (root / "access/assignments.yml").mkdir()
    monkeypatch.chdir(root)
    assert any(
        check.name == "anonymous_access" for check in checks_for([root], all=True)
    )
    result = subprocess.run(
        [sys.executable, "-m", "metrics_book.checks.access", "."],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert "project.input_type" in result.stdout
    assert "Traceback" not in result.stderr


@pytest.mark.parametrize("committed", [False, True])
def test_input_suggestion_works_without_git_restore(
    tmp_path: Path, committed: bool
) -> None:
    root = testkit.project(tmp_path / "project", "input_probe")
    name = "access/assignments.yml" if committed else "warehouse_drops.yml"
    path = root / name
    replacement = path.read_text() if path.exists() else "version: 1\ndrops: []\n"
    path.unlink(missing_ok=True)
    path.mkdir()
    (path / "anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    if committed:
        subprocess.run(["git", "add", "-A"], cwd=root, check=True, capture_output=True)
        subprocess.run(
            ["git", "commit", "-qm", "Plant fixture directory"],
            cwd=root,
            check=True,
            capture_output=True,
        )
    (finding,) = check_root(root)
    assert finding["suggestion"] == (
        "Move access/assignments.yml itself aside without following links. "
        "Do not recreate it. Use mb access for people's access."
        if committed
        else "Move the blocking file, directory or link aside, then create regular "
        "project files at the affected paths."
    )
    shutil.move(path, root / "moved_input")
    if not committed:
        path.write_text(replacement)
    assert check_root(root) == []


def test_nested_project_finding_survives_check_report(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "project", "input_probe")
    (root / "access/assignments.yml").unlink(missing_ok=True)
    (root / "access/assignments.yml").mkdir()
    invocation = Invocation(
        "anonymous_access",
        "access",
        (sys.executable, "-I", "-m", "metrics_book.checks.access", str(root)),
    )
    results = list(run_checks([invocation], subprocess_runner, tmp_path))
    with pytest.raises(typer.Exit) as caught:
        report(
            "check",
            results,
            json_output=True,
            results_key="checks",
            code=codes.CHECK_RUN,
            nothing_to_do="",
        )
    assert caught.value.exit_code == 1
    (refusal,) = json.loads(capsys.readouterr().out)["refusals"]
    assert refusal["code"] == "project.input_type"
    assert refusal["field"] == "access/assignments.yml"
    assert refusal["value"] == "directory"
