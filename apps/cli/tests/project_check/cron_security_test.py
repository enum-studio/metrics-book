from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks.project_files import main


@pytest.mark.parametrize("cron", ["#a b c\n@hourly touch${IFS}/tmp/x;#", "61 * * * *"])
@pytest.mark.parametrize("job", ["chain", "backup", "retention", "custom_job"])
def test_project_check_refuses_unsafe_cron(
    tmp_path: Path, cron: str, job: str, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "project"
    testkit.project(root, "project")
    path = root / "stack.yml"
    stack = yaml.safe_load(path.read_text())
    stack["checks"] = {"off": []}
    stack["schedules"] = [{"job": job, "cron": cron, "max_wait_seconds": 600}]
    path.write_text(yaml.safe_dump(stack))
    assert main([str(path)]) == 1
    assert "schedules[0].cron" in capsys.readouterr().out
