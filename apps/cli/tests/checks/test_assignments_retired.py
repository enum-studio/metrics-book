import json
import sys
from pathlib import Path

import pytest
import typer

from metrics_book.checks.registry import Invocation
from metrics_book.checks.report import report
from metrics_book.checks.runner import run_checks, subprocess_runner


def test_retired_assignments_survive_check_report(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / "stack.yml").write_text("format: 2\n")
    (tmp_path / "access").mkdir()
    (tmp_path / "access/assignments.yml").write_text("version: 1\n")
    argv = (sys.executable, "-m", "metrics_book.checks.access", "--database-project")
    planned = [Invocation("assignments_retired", "access", argv)]
    results = list(run_checks(planned, subprocess_runner, tmp_path))
    with pytest.raises(typer.Exit) as caught:
        report(
            "check",
            results,
            json_output=True,
            results_key="checks",
            code="check.run",
            nothing_to_do="",
        )
    assert caught.value.exit_code == 1
    document = json.loads(capsys.readouterr().out)
    (refusal,) = document["refusals"]
    assert refusal["code"] == "project.assignments_retired"
    assert refusal["field"] == "access/assignments.yml"
    assert refusal["suggestion"] == (
        "Delete access/assignments.yml and use mb access to manage people's access."
    )
    (finding,) = document["checks"][0]["findings"]
    assert finding["what"] == refusal["rule"]
