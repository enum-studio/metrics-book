import json
import os
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest
import testkit

from metrics_book.dev.workspace import locate


@pytest.mark.parametrize("arguments", [["down"], ["logs", "api"], ["reset"]])
def test_dev_commands_accept_anonymous_project_drift(
    subprocess: ModuleType, tmp_path: Path, arguments: list[str]
) -> None:
    root = testkit.project(tmp_path / "project", "i8rvp_preflight")
    (root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    (root / "terms/extra.yml").write_text("extra: true\n")
    assert locate(root).project.root == root
    result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), "dev", *arguments, "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert json.loads(result.stdout)["ok"] is True


@pytest.mark.parametrize("text", ["- first\n- second\n", "a scalar\n"])
@pytest.mark.parametrize("arguments", [["check"], ["dev", "down"]])
def test_non_mapping_stack_is_a_coded_usage_refusal(
    tmp_path: Path, text: str, arguments: list[str]
) -> None:
    root = testkit.project(tmp_path / "project", "i8rvp_preflight")
    (root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    (root / "stack.yml").write_text(text)
    result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), *arguments, "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    assert "Traceback" not in result.stdout + result.stderr
    assert json.loads(result.stdout)["refusals"][0]["code"] == "project.unusable"


def test_drifted_anonymous_project_is_refused_before_checks(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    root = testkit.project(tmp_path / "project", "i8rvp_preflight")
    (root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    (root / "terms/extra.yml").write_text("extra: true\n")
    result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), "check", "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    assert result.returncode == 1, result.stdout + result.stderr
    # 31c7484c refuses a drifted sample project before any check runs.
    document = json.loads(result.stdout)
    assert document["checks"] == []
    assert {
        "code": "anonymous_not_sample_project",
        "field": "terms/extra.yml",
    }.items() <= document["refusals"][0].items()


def test_anonymous_fifo_does_not_block_dev_down(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    root = testkit.project(tmp_path / "project", "i8rvp_preflight")
    os.mkfifo(root / "access/anonymous.yml")
    result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), "dev", "down", "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr
