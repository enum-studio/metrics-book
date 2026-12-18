from datetime import UTC, datetime

from metrics_book.project import Schedule
from metrics_book_runner.catalog.refresh_schedules import refresh_schedules


def test_data_jobs_keep_utc_recurrence_and_skip_maintenance() -> None:
    now = datetime(2026, 11, 27, 16, tzinfo=UTC)
    plans = refresh_schedules(
        (
            Schedule("chain", "0 8,16 * * MON-FRI", 60),
            Schedule("load", "15 * * * *", 60),
            Schedule("backup", "0 23 * * *", 60),
        ),
        now,
    )
    weekday, hourly = plans
    assert weekday["upcoming"][0] == "2026-11-30T08:00:00+00:00"
    assert weekday["daily_minutes"] == [480, 960]
    assert "2026-11-28" not in weekday["active_dates"]
    # Past days too: the screen reads yesterday and last month.
    assert "2026-11-26" in weekday["active_dates"]
    assert "2025-11-03" in weekday["active_dates"]
    assert "2025-11-01" not in weekday["active_dates"]
    assert hourly["upcoming"][0] == "2026-11-27T16:15:00+00:00"
    assert "active_dates" not in hourly
    assert hourly["example"] is False
