from pathlib import Path

import pytest
import testkit
from cli_support import Repository

from metrics_book.checks.changes import changed_files
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.runner import subprocess_runner


def test_brand_checks_a_deleted_report_without_a_traceback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme", code_owner="@your-github-handle")
    repository = Repository(root)
    report = "semantic/apps/report.html"
    repository.write(report, "<style></style>\n")
    repository.commit()
    (root / report).unlink()
    monkeypatch.chdir(root)
    paths = changed_files(root)
    assert Path(report) in paths
    check = next(
        check for check in checks_for(paths, all=False) if check.name == "brand"
    )
    planned = invocations(check, paths)
    assert len(planned) == 1

    outcome = subprocess_runner(planned[0].argv, root)

    assert outcome.exit_code == 0, outcome.output
    assert "Traceback" not in outcome.output


def test_lockfile_scanner_does_not_receive_a_deleted_lockfile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repository = Repository(tmp_path)
    repository.write("uv.lock", "version = 1\n")
    repository.commit()
    (tmp_path / "uv.lock").unlink()
    monkeypatch.chdir(tmp_path)
    paths = changed_files(tmp_path)
    check = next(
        check for check in checks_for(paths, all=True) if check.name == "osv_scanner"
    )

    assert invocations(check, paths) == []
