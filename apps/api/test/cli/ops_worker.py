import os
from pathlib import Path

import psycopg

from metrics_book.project import load_project
from metrics_book_runner import cli
from metrics_book_runner.cli import take_and_run


def build_lane_quiet_on_a_test_host(*, wait: float = 0) -> bool:
    """This bridge runs on the test host, not in the runner's container. On a
    Linux host the person running the tests is often uid 1000, the build lane's
    uid, so every test process reads as a busy build lane and no request is
    ever taken; macOS skips the check. take_and_run's containment check before
    each job reads this too, so on Linux the ops harness proves nothing about
    lane isolation. The runner's own tests prove it
    (sync_lane_isolation_security_test.py)."""
    return True


def main() -> None:
    if os.environ.get("MB_TEST_OPS") != "1":
        raise RuntimeError("Only the synthetic ops harness may run this bridge")
    cli.build_lane_quiet = build_lane_quiet_on_a_test_host
    project = load_project(Path(os.environ["PROJECT_ROOT"]))
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        take_and_run(connection, project, os.environ["GIT_SHA"])


if __name__ == "__main__":
    main()
