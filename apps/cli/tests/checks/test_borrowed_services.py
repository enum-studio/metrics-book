"""mb check stops a shared test service at the end of a run only if that run
started it and no other run of the checkout still holds a lease."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

from metrics_book.checks import services
from metrics_book.checks.builtin import TEST_SERVICES
from metrics_book.checks.services import API_TEST_STACK, LEASES, Service, borrowed


def python(code: str) -> tuple[str, ...]:
    return (sys.executable, "-c", f"import os, sys; {code}")


@pytest.fixture
def stack(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A fake service whose state is a file: present means running."""
    (tmp_path / "service.py").write_text("")
    state = tmp_path / "up"
    monkeypatch.setitem(
        services.SERVICES,
        API_TEST_STACK,
        Service(
            script=Path("service.py"),
            running=python(f"sys.exit(0 if os.path.exists({str(state)!r}) else 1)"),
            stop=python(f"os.remove({str(state)!r})"),
        ),
    )
    return state


def test_a_service_the_run_started_is_stopped(tmp_path: Path, stack: Path) -> None:
    with borrowed([API_TEST_STACK, API_TEST_STACK], tmp_path) as outcome:
        stack.touch()
    assert outcome.services == {API_TEST_STACK: "stopped"}
    assert not stack.exists()
    assert not any((tmp_path / LEASES).iterdir())


def test_a_service_already_running_is_left_alone(tmp_path: Path, stack: Path) -> None:
    stack.touch()
    with borrowed([API_TEST_STACK], tmp_path) as outcome:
        pass
    assert outcome.services == {API_TEST_STACK: "was running"}
    assert stack.exists()


def test_another_live_run_keeps_the_service_up(tmp_path: Path, stack: Path) -> None:
    other = subprocess.Popen(python("__import__('time').sleep(60)"))
    try:
        (tmp_path / LEASES).mkdir(parents=True)
        (tmp_path / LEASES / str(other.pid)).touch()
        with borrowed([API_TEST_STACK], tmp_path) as outcome:
            stack.touch()
    finally:
        other.kill()
        other.wait()
    assert outcome.services == {API_TEST_STACK: "left running"}
    assert stack.exists()


def test_a_stale_lease_is_removed_and_does_not_hold_the_service(
    tmp_path: Path, stack: Path
) -> None:
    ended = subprocess.run(
        python("print(os.getpid())"), capture_output=True, text=True, check=True
    )
    stale = tmp_path / LEASES / ended.stdout.strip()
    stale.parent.mkdir(parents=True)
    stale.touch()
    with borrowed([API_TEST_STACK], tmp_path) as outcome:
        stack.touch()
    assert outcome.services == {API_TEST_STACK: "stopped"}
    assert not stale.exists()


def test_a_file_that_is_no_lease_neither_holds_the_service_nor_stops_the_run(
    tmp_path: Path, stack: Path
) -> None:
    (tmp_path / LEASES).mkdir(parents=True)
    (tmp_path / LEASES / ".DS_Store").touch()
    with borrowed([API_TEST_STACK], tmp_path) as outcome:
        stack.touch()
    assert outcome.services == {API_TEST_STACK: "stopped"}


def test_a_failed_stop_is_reported(tmp_path: Path, stack: Path) -> None:
    with borrowed([API_TEST_STACK], tmp_path) as outcome:
        pass
    assert outcome.services == {API_TEST_STACK: "stop failed: 1"}


def test_the_lease_is_this_process_while_the_run_lasts(
    tmp_path: Path, stack: Path
) -> None:
    with borrowed([API_TEST_STACK], tmp_path):
        assert [lease.name for lease in (tmp_path / LEASES).iterdir()] == [
            str(os.getpid())
        ]


def test_a_checkout_without_the_service_borrows_nothing(tmp_path: Path) -> None:
    with borrowed([API_TEST_STACK], tmp_path) as outcome:
        pass
    assert outcome.services == {}
    assert not (tmp_path / ".metrics_book").exists()


def test_the_suites_that_use_the_api_test_stack_borrow_it() -> None:
    assert set(TEST_SERVICES) == {
        Path("apps/cli"),
        Path("apps/api"),
        Path("apps/web"),
        Path("stack/runner"),
    }
    assert all(names == {API_TEST_STACK} for names in TEST_SERVICES.values())
