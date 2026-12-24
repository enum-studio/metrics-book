"""UTC recurrence bounds shared by project checks and the runner."""

import difflib
import json
import sys
from calendar import monthrange
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from itertools import pairwise
from pathlib import Path

import croniter

from metrics_book.output import codes
from metrics_book.project import Schedule
from metrics_book.project.jobs import JOB_NAMES
from metrics_book.project.pipelines import FOLDER, find_packages


def next_occurrence(cron: str, after: datetime) -> datetime:
    if len(cron.split()) != 5 or after.tzinfo is None:
        raise ValueError("cron needs five fields and an aware UTC anchor")
    result = next(
        croniter.croniter(cron, after.astimezone(UTC), day_or=True, ret_type=datetime)
    )
    assert isinstance(result, datetime)
    return result


def next_job_deadline(
    cron: str, last_scheduled_at: datetime, max_wait_seconds: int
) -> datetime:
    return next_occurrence(cron, last_scheduled_at) + timedelta(
        seconds=max_wait_seconds + 60
    )


def schedule_heartbeat_seconds(cron: str, now: datetime, max_wait_seconds: int) -> int:
    """Largest UTC occurrence gap, plus wait and grace."""
    next_occurrence(cron, now)
    expanded, nth_weekdays = croniter.croniter.expand(cron)
    # An nth weekday such as 0#1 expands its day fields to "*" but fires on
    # few days, so only a schedule without one is the same every day.
    if expanded[2:5] == [["*"], ["*"], ["*"]] and not nth_weekdays:
        offsets = _daily_offsets(expanded)
        maximum = max((b - a for a, b in pairwise(offsets)), default=0)
        return max(maximum, 86400 - offsets[-1] + offsets[0]) + max_wait_seconds + 60
    return _schedule_heartbeat_seconds_walk(cron, now, max_wait_seconds)


def _daily_offsets(expanded: Sequence[Sequence[int | str]]) -> list[int]:
    """Each occurrence's seconds after UTC midnight, in order."""
    minutes = range(60) if expanded[0] == ["*"] else expanded[0]
    hours = range(24) if expanded[1] == ["*"] else expanded[1]
    return sorted(
        int(hour) * 3600 + int(minute) * 60 for hour in hours for minute in minutes
    )


def _schedule_heartbeat_seconds_walk(
    cron: str, now: datetime, max_wait_seconds: int
) -> int:
    """Largest UTC occurrence gap over eight years, plus wait and grace.

    Skip each day's interior after calculating its time-of-day gaps once.
    Minute schedules then cost days, rather than millions of occurrences.
    Include the gaps straddling the window, including leap-century gaps.
    """
    first = next_occurrence(cron, now)
    previous = next(
        croniter.croniter(cron, first, day_or=True, is_prev=True, ret_type=datetime)
    )
    assert isinstance(previous, datetime)
    offsets = _daily_offsets(croniter.croniter.expand(cron)[0])
    maximum = max((b - a for a, b in pairwise(offsets)), default=0)
    now = now.astimezone(UTC)
    horizon = now.replace(
        year=now.year + 8, day=min(now.day, monthrange(now.year + 8, now.month)[1])
    )
    while True:
        maximum = max(maximum, int((first - previous).total_seconds()))
        if first > horizon:
            break
        midnight = first.replace(hour=0, minute=0, second=0, microsecond=0)
        previous = midnight + timedelta(seconds=offsets[-1])
        first = next_occurrence(cron, midnight + timedelta(days=1, microseconds=-1))
    return maximum + max_wait_seconds + 60


# The core schedules these itself, unless stack.yml says when.
DEFAULTS = (
    Schedule("backup", "0 2 * * *", 600),
    Schedule("restore_test", "0 3 1 * *", 600),
    Schedule("retention", "30 2 * * *", 600),
    Schedule("anonymous_prune", "0 3 * * *", 600),
)


def maintenance_refusal(schedule: Schedule, index: int) -> dict[str, str] | None:
    if schedule.job == "sync":
        return {
            "code": "sync_schedule_reserved",
            "field": f"schedules[{index}].job",
            "value": "sync",
            "rule": "Sync schedules would overwrite the sync observer's metrics",
            "suggestion": "Remove this schedule; use syncs.yml triggers instead",
        }
    if schedule.job == "copy_raw":
        return {
            "code": codes.COPY_RAW_STARTED_BY_HAND,
            "field": f"schedules[{index}].job",
            "value": "copy_raw",
            "rule": "copy_raw reads every raw row of the cloud warehouse, which bills "
            "it, so a person starts it after reading its plan",
            "suggestion": "Remove this schedule; run mbr run copy_raw in jobs instead",
        }
    # With them the job would refuse every request, and the default would be gone.
    if schedule.sources and schedule.job in {entry.job for entry in DEFAULTS}:
        return sources_job_refusal(schedule, index)
    if schedule.job not in {"backup", "retention"}:
        return None
    if schedule.max_wait_seconds > 86400:
        return {
            "code": "maintenance_schedule_wait",
            "field": f"schedules[{index}].max_wait_seconds",
            "value": str(schedule.max_wait_seconds),
            "rule": f"{schedule.job} max_wait_seconds must be at most 86400",
            "suggestion": "Use max_wait_seconds: 600",
        }
    try:
        if schedule_heartbeat_seconds(schedule.cron, datetime.now(UTC), 0) <= 86460:
            return None
    except (ValueError, croniter.CroniterError, OverflowError):
        pass
    return {
        "code": "maintenance_schedule_gap",
        "field": f"schedules[{index}].cron",
        "value": schedule.cron,
        "rule": f"{schedule.job} must run at least daily in UTC",
        "suggestion": "Use 0 2 * * * for backup or 30 2 * * * for retention",
    }


def sources_job_refusal(schedule: Schedule, index: int) -> dict[str, str]:
    return {
        "code": codes.SCHEDULE_SOURCES_JOB,
        "field": f"schedules[{index}].sources",
        "value": schedule.job,
        "rule": "Only load and the project's own jobs take sources; "
        f"{schedule.job} does not",
        "suggestion": "Remove sources here, or schedule the job load with them",
    }


def sources_refusal(
    schedule: Schedule, index: int, project_root: Path
) -> dict[str, str] | None:
    """Why the entry's `sources` cannot do what they say: a core job that would
    not read them, or a name that is no package in pipelines/."""
    if not schedule.sources:
        return None
    if schedule.job in JOB_NAMES - {"load"}:
        return sources_job_refusal(schedule, index)
    packages = find_packages(project_root / FOLDER)
    unknown = [source for source in schedule.sources if source not in packages]
    if not unknown:
        return None
    near = difflib.get_close_matches(unknown[0], packages, n=1)
    return {
        "code": codes.SCHEDULE_SOURCE_UNKNOWN,
        "field": f"schedules[{index}].sources",
        "value": ", ".join(unknown),
        "rule": f"Each source is a package in {FOLDER}/; there is none by this name",
        "suggestion": f"Use {near[0]}"
        if near
        else f"Use one of: {', '.join(packages)}"
        if packages
        else f"Add {FOLDER}/{unknown[0]}/__init__.py, or remove sources",
    }


def effective_schedules(schedules: Sequence[Schedule]) -> tuple[Schedule, ...]:
    accepted = []
    for index, entry in enumerate(schedules):
        refusal = maintenance_refusal(entry, index)
        if refusal is not None:
            print(json.dumps(refusal), file=sys.stderr)
        else:
            accepted.append(entry)
    explicit = {entry.job for entry in accepted}
    return (*accepted, *(entry for entry in DEFAULTS if entry.job not in explicit))
