import os
import shutil
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from tempfile import TemporaryDirectory

import psycopg
import pytest
from testkit.postgres import container_name

from metrics_book.project import Project
from metrics_book_runner.warehouses import Warehouse

ROOT = Path(__file__).resolve().parents[4]


@pytest.fixture
def library() -> Iterator[Path]:
    # The real catalog resolver must still find this checkout's template library.
    with TemporaryDirectory(
        prefix=container_name() + "_preview-import-", dir=ROOT / ".metrics_book/state"
    ) as directory:
        yield Path(directory)


def test_preview_import_failure_is_recorded_after_publish(
    job_project: Project, warehouse: Warehouse, library: Path
) -> None:
    source = Path(__file__).parent / "fixtures/pipelines/fixture_orders"
    shutil.copytree(source, job_project.root / "pipelines/fixture_orders")
    shutil.copytree(
        ROOT / "stack/runner/src/metrics_book_runner", library / "metrics_book_runner"
    )
    (library / "metrics_book_runner/jobs/report_previews.py").write_text(
        "raise ImportError('synthetic missing preview dependency')\n"
    )
    # The run is in a child process, so conftest's in_process_build_lane patch
    # does not reach it: the child applies the same one. Without it a Linux test
    # host running as uid 1000 reads as a busy build lane, and the child fails
    # build_lane_not_quiescent and parks the lane until it is killed.
    script = """
import os, sys
sys.path.insert(0,sys.argv[1])
from metrics_book.project import load_project
from metrics_book_runner import cli
from metrics_book_runner.cli import execute
from metrics_book_runner.descendants import LANE_UIDS
if sys.platform == 'linux' and os.geteuid() in LANE_UIDS['build']:
    cli.build_lane_quiet = lambda *, wait=0: True
project=load_project(__import__('pathlib').Path(sys.argv[2]))
outcome=execute(project, 'chain', trigger='manual', arguments={})
assert outcome.status == 'passed', outcome.error
print('IMPORT_PROBE_RUN='+outcome.run_id)
"""
    result = subprocess.run(
        [sys.executable, "-I", "-c", script, str(library), str(job_project.root)],
        capture_output=True,
        check=False,
        text=True,
        timeout=300,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    run_id = result.stdout.split("IMPORT_PROBE_RUN=")[-1].strip()
    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        assert connection.execute(
            "select status from run_step where run_id=%s and kind='preview'", (run_id,)
        ).fetchall() == [("failed",)]
        assert connection.execute(
            "select status from run_step where run_id=%s and kind='publish'", (run_id,)
        ).fetchall() == [("passed",)]
