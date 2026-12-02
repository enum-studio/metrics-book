from datetime import UTC, datetime, timedelta, timezone

import pytest

from metrics_book.project import schedules


def test_every_day_heartbeat_does_not_walk(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = 0
    original = schedules.next_occurrence

    def counted(cron: str, after: datetime) -> datetime:
        nonlocal calls
        calls += 1
        return original(cron, after)

    monkeypatch.setattr(schedules, "next_occurrence", counted)
    assert (
        schedules.schedule_heartbeat_seconds("0 3 * * *", datetime.now(UTC), 0) == 86460
    )
    assert calls <= 1


@pytest.mark.parametrize(
    "cron",
    [
        "* * * * *",
        "*/5 * * * *",
        "0 * * * *",
        "0 3 * * *",
        "15,45 2,14 * * *",
        "0 0 * * *",
        "59 23 * * *",
        "*/7 */3 * * *",
        "0 0-23/6 * * *",
        "30 1 * * *",
    ],
)
@pytest.mark.parametrize(
    "now",
    [
        datetime(2024, 2, 29, tzinfo=UTC),
        datetime(2025, 12, 31, 23, 59, tzinfo=UTC),
        datetime(2026, 6, 1, tzinfo=timezone(timedelta(hours=5, minutes=30))),
        datetime(2099, 12, 31, tzinfo=UTC),
    ],
)
@pytest.mark.parametrize("max_wait", [0, 600])
def test_every_day_heartbeat_matches_walk(
    cron: str, now: datetime, max_wait: int
) -> None:
    assert schedules.schedule_heartbeat_seconds(cron, now, max_wait) == (
        schedules._schedule_heartbeat_seconds_walk(cron, now, max_wait)
    )


@pytest.mark.parametrize(
    ("cron", "gap"),
    [
        ("0 3 * * 1", 7 * 86400),
        ("0 3 1 * *", 31 * 86400),
        ("0 3 * 2 *", 338 * 86400),
        ("0 0 29 2 *", (8 * 365 + 1) * 86400),
        # Day fields expand to "*", but 0#1 keeps only first Sundays.
        ("0 3 * * 0#1,1-6", 35 * 86400),
    ],
)
def test_restricted_days_keep_walk(
    cron: str, gap: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = datetime(2099, 12, 31, tzinfo=UTC)
    original = schedules._schedule_heartbeat_seconds_walk
    calls = 0

    def counted(cron: str, now: datetime, max_wait: int) -> int:
        nonlocal calls
        calls += 1
        return original(cron, now, max_wait)

    monkeypatch.setattr(schedules, "_schedule_heartbeat_seconds_walk", counted)
    assert schedules.schedule_heartbeat_seconds(cron, now, 600) == gap + 660
    assert calls == 1
