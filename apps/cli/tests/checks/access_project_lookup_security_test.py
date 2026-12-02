import json
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.parametrize("marker", ["directory", "dangling_link"])
@pytest.mark.parametrize(
    ("flags", "code", "field"),
    [
        ([], "project.input_type", "stack.yml"),
        (
            ["--database-project"],
            "project.assignments_retired",
            "access/assignments.yml",
        ),
        (["--admin-guard"], "access_admin_guard", "access/policies"),
    ],
)
def test_access_checks_find_projects_with_invalid_stack_markers(
    tmp_path: Path, marker: str, flags: list[str], code: str, field: str
) -> None:
    root = tmp_path / "project"
    nested = root / "access"
    nested.mkdir(parents=True)
    (nested / "assignments.yml").write_text("[]\n")
    stack = root / "stack.yml"
    if marker == "directory":
        stack.mkdir()
    else:
        stack.symlink_to(root / "missing.yml")
    result = subprocess.run(
        [sys.executable, "-m", "metrics_book.checks.access", *flags, str(nested)],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 1, result.stdout + result.stderr
    (finding,) = [json.loads(line) for line in result.stdout.splitlines()]
    assert finding["code"] == code
    assert finding["field"] == field
    assert finding["file"] == str(root / field)
