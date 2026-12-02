from pathlib import Path

import psycopg
import pytest
from runner_support import GIT_SHA, mbr, write_project
from testkit.postgres import Database

from metrics_book.project import Schedule
from metrics_book_runner.schedule import render_crontab


@pytest.mark.parametrize(
    "cron",
    ["#a b c\n@hourly touch${IFS}/tmp/x;#", "0 * * * *\n", "61 * * * *", "0 0 31 2 *"],
)
@pytest.mark.parametrize(
    "job", ["chain", "backup", "retention", "expire_query_results", "usage"]
)
def test_render_crontab_refuses_unsafe_cron(cron: str, job: str) -> None:
    with pytest.raises(ValueError, match=r"schedules\[0\].cron"):
        render_crontab([Schedule(job, cron, 600)])


@pytest.mark.parametrize("job", ["chain;id", "chain\nwhoami", "CHAIN", "", "chain-job"])
def test_render_crontab_refuses_unsafe_job(job: str) -> None:
    with pytest.raises(ValueError, match=r"schedules\[0\].job"):
        render_crontab([Schedule(job, "0 * * * *", 600)])


def test_worker_reports_crontab_refusal_without_a_traceback(
    database: Database, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = write_project(
        tmp_path / "project",
        schedules=[{"job": "chain", "cron": "0 0 31 2 *", "max_wait_seconds": 600}],
    )
    monkeypatch.setenv("PROJECT_ROOT", str(root))
    monkeypatch.setenv("GIT_SHA", GIT_SHA)
    child = mbr("worker", "--with-scheduler")
    try:
        output, _ = child.communicate(timeout=10)
    finally:
        if child.poll() is None:
            child.kill()
            child.communicate(timeout=5)
    assert child.returncode == 2, output
    assert output.strip().endswith("schedules[0].cron cannot schedule safely")
    assert "Traceback" not in output
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute("select count(*) from job_request").fetchone() == (0,)
