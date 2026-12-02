"""Read-only UTC forecasts for the data jobs registered with supercronic."""

from datetime import UTC, datetime, timedelta

from croniter import croniter

from metrics_book.project import Schedule


def refresh_schedules(
    schedules: tuple[Schedule, ...], now: datetime
) -> list[dict[str, object]]:
    entries = []
    for entry in schedules:
        if entry.job not in {"load", "chain", "transform", "publish"}:
            continue
        anchor = now.astimezone(UTC)
        recurrence = croniter(entry.cron, anchor, ret_type=datetime)
        minutes, hours, *_ = recurrence.expanded
        days = entry.cron.split()[2:]
        forecast: dict[str, object] = {
            "cron": entry.cron,
            "job": entry.job,
            "timezone": "UTC",
            "example": False,
            "upcoming": [next(recurrence).isoformat() for _ in range(8)],
            "daily_minutes": sorted(
                int(hour) * 60 + int(minute)
                for hour in (range(24) if hours == ["*"] else hours)
                for minute in (range(60) if minutes == ["*"] else minutes)
            ),
        }
        if days != ["*", "*", "*"]:
            midnight = anchor.replace(hour=0, minute=0, second=0, microsecond=0)
            calendar = croniter(
                "0 0 " + " ".join(days),
                midnight - timedelta(seconds=1),
                ret_type=datetime,
            )
            dates = []
            while (date := next(calendar)) < midnight + timedelta(days=370):
                dates.append(date.date().isoformat())
            forecast["active_dates"] = dates
        entries.append(forecast)
    return entries
