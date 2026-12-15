import os
import signal
import subprocess
import sys
from types import SimpleNamespace

import pytest

from metrics_book_runner import descendants


@pytest.mark.parametrize("system", ["Darwin", "Linux"])
def test_surviving_descendant_gets_exactly_two_logical_seconds(
    monkeypatch: pytest.MonkeyPatch,
    system: str,
) -> None:
    monkeypatch.setattr(descendants, "platform", SimpleNamespace(system=lambda: system))
    now = 0.0

    def advance(seconds: float) -> None:
        nonlocal now
        assert now < 2, "cleanup continued beyond logical second 2"
        now = min(2.0, now + seconds)

    clock = SimpleNamespace(monotonic=lambda: now, sleep=advance)
    monkeypatch.setattr(descendants, "time", clock)
    monkeypatch.setattr(descendants, "descendant_ids", lambda excluded, deadline: {42})
    monkeypatch.setattr(descendants, "process_uid", {42: 1000}.get)
    monkeypatch.setattr(descendants, "kill_lane_process", lambda pid, lane: None)
    monkeypatch.setattr(os, "kill", lambda *args: None)
    monkeypatch.setattr(os, "killpg", lambda *args: None)
    monkeypatch.setattr(os, "wait4", lambda *args: (0, 0, None))
    monkeypatch.setattr(descendants, "_failures", [])
    with pytest.raises(descendants.DescendantsSurvived, match="2-second cleanup"):
        descendants.stop_descendants(set(), 41, True)
    assert now == 2


def test_a_main_process_that_exited_before_the_stop_is_reaped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """macOS will not signal a group that holds only an exited process."""
    monkeypatch.setattr(
        descendants, "platform", SimpleNamespace(system=lambda: "Darwin")
    )
    monkeypatch.setattr(descendants, "_failures", [])
    process = subprocess.Popen(
        [sys.executable, "-c", "raise SystemExit(7)"], start_new_session=True
    )
    assert os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT) is not None
    result = descendants.stop_descendants(set(), process.pid, False)
    assert result is not None
    process.returncode = result[0]
    assert process.returncode == 7
    assert descendants._failures == []


@pytest.mark.parametrize("empty_at_once", [False, True])
def test_a_refused_group_stops_only_once_the_main_process_is_waited_for(
    monkeypatch: pytest.MonkeyPatch, empty_at_once: bool
) -> None:
    """What macOS answers, replayed, so that Linux proves the same."""
    monkeypatch.setattr(
        descendants, "platform", SimpleNamespace(system=lambda: "Darwin")
    )
    monkeypatch.setattr(descendants, "_failures", [])
    answers = iter([(0, 0, None), (41, 7 << 8, None)])
    waited = []
    asked = []

    def wait(pid: int, options: int) -> tuple[int, int, None]:
        answer = next(answers)
        waited.append(answer[0])
        return answer

    def signal_group(pid: int, number: int) -> None:
        asked.append(pid)
        if 41 in waited or (empty_at_once and len(asked) > 1):
            raise ProcessLookupError
        raise PermissionError

    monkeypatch.setattr(os, "killpg", signal_group)
    monkeypatch.setattr(os, "kill", lambda *args: None)
    monkeypatch.setattr(os, "wait4", wait)
    assert descendants.stop_descendants(set(), 41, False) == (7, None)
    assert waited == [0, 41]


def test_a_group_with_a_member_nobody_may_signal_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The main process is reaped, but macOS still says the group is not empty."""
    monkeypatch.setattr(
        descendants, "platform", SimpleNamespace(system=lambda: "Darwin")
    )
    monkeypatch.setattr(descendants, "_failures", [])
    asked = []

    def not_permitted(pid: int, number: int) -> None:
        asked.append((pid, number))
        raise PermissionError

    monkeypatch.setattr(os, "killpg", not_permitted)
    monkeypatch.setattr(os, "wait4", lambda pid, options: (pid, 0, None))
    with pytest.raises(descendants.DescendantsSurvived, match="could not be stopped"):
        descendants.stop_descendants(set(), 41, False, timeout=0.05)
    assert len(asked) > 2
    assert set(asked) == {(41, signal.SIGKILL)}
