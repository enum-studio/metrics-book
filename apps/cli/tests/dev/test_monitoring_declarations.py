import json
import stat
import subprocess
import sys
from pathlib import Path

import pytest
import testkit

from metrics_book.dev import DevError
from metrics_book.dev.images import project_images
from metrics_book.dev.monitoring import check_declarations, provision_previews
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import open_stack
from metrics_book.dev.workspace import locate
from metrics_book.project import load_project


@pytest.mark.parametrize("entry", ["monitoring", "preview", "cli"])
def test_unreadable_access_is_refused(tmp_path: Path, entry: str) -> None:
    project = load_project(
        testkit.project(tmp_path / "project", "declarations_fixture")
    )
    stack = open_stack(
        locate(project.root), project_images(project.stack.name, "a" * 40)
    )
    access = project.root / "access"
    original_mode = stat.S_IMODE(access.stat().st_mode)
    access.chmod(0)
    try:
        if entry == "cli":
            result = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "metrics_book",
                    "dev",
                    "up",
                    "--with-monitoring",
                    "--json",
                ],
                cwd=project.root,
                capture_output=True,
                text=True,
                check=False,
            )
            assert result.returncode == 1
            refusals = json.loads(result.stdout)["refusals"]
            # The metadata walk refuses the unreadable directory before opening files.
            assert refusals
            for refusal in refusals:
                assert refusal["code"] == "filesystem.error"
                assert refusal["field"] == str(access)
            assert "Traceback" not in result.stderr
        else:
            with pytest.raises(DevError, match=f"^{entry}_declarations:"):
                if entry == "monitoring":
                    check_declarations(project.root)
                else:
                    provision_previews(stack, SubprocessExecutor())
    finally:
        access.chmod(original_mode)


def test_json_help_lists_the_dev_up_retired_assignment_refusal() -> None:
    result = subprocess.run(
        [sys.executable, "-m", "metrics_book", "--help", "--json"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    command = next(
        command
        for command in json.loads(result.stdout)["commands"]
        if command["name"] == "dev up"
    )
    assert "project.assignments_retired" in command["refusal_codes"]
