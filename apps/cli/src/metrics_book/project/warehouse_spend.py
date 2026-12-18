import calendar
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from functools import cache

import croniter

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError, StackConfig

NON_BILLING_JOBS = frozenset({"noop", "expire_query_results"})


class WarehouseSpendError(ProjectError, RefusalError):
    def __init__(self, refusals: list[Refusal], message: str | None = None) -> None:
        # ProjectError's own __init__ takes a message; a refusal list is not one.
        RefusalError.__init__(self, refusals, message)
        self.field, self.value, self.suggestion = refusals[0].field, None, None


def manual_run_limit(stack: StackConfig) -> tuple[int, str]:
    """How many chains people may start by hand in one UTC day, and the setting
    to raise for more: manual_runs_per_day, or on a warehouse that bills by the run
    what its busiest scheduled day leaves of max_chain_runs_per_day, if no more. A
    project that turned manual runs off set that itself."""
    limit = stack.warehouse.settings.get("max_chain_runs_per_day")
    if isinstance(limit, int) and stack.manual_runs_per_day:
        left = max(0, limit - busiest_day_runs(stack))
        if left <= stack.manual_runs_per_day:
            return left, "max_chain_runs_per_day"
    return stack.manual_runs_per_day, "manual_runs_per_day"


def busiest_day_runs(stack: StackConfig) -> int:
    """The billable runs the schedules plan on their busiest UTC day."""
    runs_by_day: Counter[date] = Counter()
    for index, schedule in enumerate(stack.schedules):
        if schedule.job in NON_BILLING_JOBS:
            continue
        try:
            for calendar_year in calendar_types():
                runs_by_day.update(dict(scheduled_days(schedule.cron, calendar_year)))
        except croniter.CroniterError as error:
            raise WarehouseSpendError(
                [
                    Refusal(
                        codes.WAREHOUSE_SCHEDULE_INVALID,
                        f"schedules[{index}].cron",
                        type(error).__name__,
                        "Use a recurring five-field UTC cron.",
                        "Correct the billable job's schedule.",
                    )
                ]
            ) from error
    return max(runs_by_day.values(), default=0)


def refuse_unbudgeted_schedule(stack: StackConfig) -> None:
    limit = stack.warehouse.settings.get("max_chain_runs_per_day")
    if not isinstance(limit, int):
        return
    daily_runs = busiest_day_runs(stack)
    if daily_runs > limit:
        field = "warehouse.settings.max_chain_runs_per_day"
        rule = (
            f"stack.yml: {field}: counted {daily_runs} daily billable runs; "
            f"the limit is {limit}."
        )
        suggestion = (
            "lower the cron's frequency or raise the limit knowing each run bills."
        )
        raise WarehouseSpendError(
            [
                Refusal(
                    codes.WAREHOUSE_SCHEDULE_BUDGET,
                    field,
                    daily_runs,
                    rule,
                    suggestion,
                )
            ],
            f"{rule} {suggestion}",
        )


@cache
def calendar_types() -> tuple[int, ...]:
    # A year has one of fourteen layouts. 2000..2027 contains every combination
    # of leap status and January 1 weekday, so every date/weekday collision fits.
    layouts: dict[tuple[bool, int], int] = {}
    for year in range(2000, 2028):
        layouts.setdefault((calendar.isleap(year), date(year, 1, 1).weekday()), year)
    return tuple(layouts.values())


@cache
def scheduled_days(cron: str, year: int) -> tuple[tuple[date, int], ...]:
    start = datetime(year, 1, 1, tzinfo=UTC)
    stop = datetime(year + 1, 1, 1, tzinfo=UTC)
    expanded = croniter.croniter(cron, start).expanded
    # Enumerate days, not every billed minute. UTC has no DST-shortened days.
    per_day = (60 if expanded[0] == ["*"] else len(expanded[0])) * (
        24 if expanded[1] == ["*"] else len(expanded[1])
    )
    days = croniter.croniter(
        "0 0 " + " ".join(cron.split()[2:]),
        start - timedelta(microseconds=1),
        ret_type=datetime,
        max_years_between_matches=4,
    )
    result = []
    for occurrence in days:
        assert isinstance(occurrence, datetime)
        if occurrence >= stop:
            break
        result.append((occurrence.date(), per_day))
    return tuple(result)
