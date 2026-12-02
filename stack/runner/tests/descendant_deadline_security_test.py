import os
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
