"""Pin step interpreter selection and crash limits without starting containers."""

import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from metrics_book_runner import descendants, identity

ROOT = Path(__file__).resolve().parents[2]
STEP_PYTHON = str(Path(sys.executable).with_name("python-step"))


@pytest.fixture
def worker_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(identity, "is_worker", lambda: True)
    monkeypatch.setattr(identity.platform, "system", lambda: "Linux")
    monkeypatch.setattr(identity.os, "geteuid", lambda: 1001)
    monkeypatch.setattr(identity, "process_status", lambda: {b"CapBnd": b"0"})


@pytest.mark.parametrize(
    "maintenance,executable,expected",
    [
        (False, sys.executable, STEP_PYTHON),
        (True, sys.executable, sys.executable),
        (False, "python3", "python3"),
    ],
)
def test_step_interpreter_selector(
    worker_identity: None, maintenance: bool, executable: str, expected: str
) -> None:
    command = identity.child_command([executable, "-I"], maintenance=maintenance)
    assert command[command.index("--") + 1 :] == [expected, "-I"]


@pytest.mark.parametrize("uid", [1000, 1002, 1003, 1004, 1005, 1006])
def test_lane_keeps_the_protected_interpreter(worker_identity: None, uid: int) -> None:
    command = identity.lane_command(uid, [sys.executable, "-I"])
    assert command[command.index("--") + 1 :] == [sys.executable, "-I"]
    assert STEP_PYTHON not in command


def test_sync_keeps_the_protected_interpreter(worker_identity: None) -> None:
    command = identity.sync_command(
        "metrics_book_runner.jobs.sync", state_uri="file:///state"
    )
    assert command[command.index("--") + 1] == sys.executable
    assert STEP_PYTHON not in command


def test_a_sender_runs_as_the_action_lanes_user_and_a_sync_as_its_own(
    worker_identity: None,
) -> None:
    sender = identity.sync_command("metrics_book_runner.action_lane")
    assert {"--reuid=1005", "--regid=1005", "--clear-groups"} <= set(sender)
    assert sender[sender.index("--") + 1] == sys.executable
    assert STEP_PYTHON not in sender
    for module in ("jobs.sync", "notification_child", "protection"):
        command = identity.sync_command(
            f"metrics_book_runner.{module}", state_uri="file:///state"
        )
        assert {"--reuid=1003", "--regid=1003", "--clear-groups"} <= set(command)
    # The private state is the sync child's alone.
    with pytest.raises(ValueError, match="action_state_uri_refused"):
        identity.sync_command(
            "metrics_book_runner.action_lane", state_uri="file:///state"
        )


@pytest.mark.parametrize("uid", [0, 999, 1001, 1007, 10001])
def test_no_other_user_is_a_lanes(worker_identity: None, uid: int) -> None:
    with pytest.raises(ValueError, match="lane_identity"):
        identity.lane_command(uid, [sys.executable])


def test_no_user_is_in_two_lanes() -> None:
    assert {
        "build": {1000, 1002},
        "sync": {1003},
        "actions": {1004, 1005},
        "feeds": {1006},
    } == descendants.LANE_UIDS


def compose_files_defining_jobs() -> list[str]:
    tracked = subprocess.run(
        ["git", "ls-files", "*compose*.yml", "*compose*.yaml"],
        cwd=ROOT,
        capture_output=True,
        check=True,
        text=True,
    ).stdout.split()
    return [
        path
        for path in tracked
        if "jobs"
        in (yaml.safe_load((ROOT / path).read_text()) or {}).get("services", {})
    ]


JOBS_COMPOSE_FILES = compose_files_defining_jobs()


def test_the_scan_finds_every_known_jobs_compose_file() -> None:
    assert {
        "stack/compose.yml",
        "stack/dev/compose.dev.yml",
        "apps/cli/src/metrics_book/assets/compose.yml",
        "apps/cli/src/metrics_book/dev/shipped/dev/compose.dev.yml",
        "examples/ecommerce/compose.yml",
    } <= set(JOBS_COMPOSE_FILES)


@pytest.mark.parametrize("path", JOBS_COMPOSE_FILES)
def test_jobs_blocks_file_and_pipe_core_dumps(path: str) -> None:
    jobs = yaml.safe_load((ROOT / path).read_text())["services"]["jobs"]
    assert jobs["ulimits"]["core"] == 1
