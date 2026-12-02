import json
import math
import os
import re
import stat
import subprocess
import time
from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass, field
from datetime import UTC, date, datetime
from decimal import Decimal, InvalidOperation
from functools import partial
from pathlib import Path

from metrics_book.ops.jobs import retry_delay
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote import JsonValue
from metrics_book.remote.client import ApiClient
from metrics_book.result_values import DAY, calendar_date

MAX_METRICS = 500
# Each metric costs two query tokens of the 60 a minute one key may spend, so
# one metric starts every 2 seconds. The extra tenth keeps a margin.
SECONDS_PER_METRIC = 2.1
DEFAULT_PATH = Path(".metrics_book/state/verify_baseline.json")
DATE = DAY
GIT_SHA = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
WINDOW = re.compile(r"|" + DAY.pattern)
RUN_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


@dataclass(frozen=True)
class Point:
    start: str
    value: str


@dataclass(frozen=True)
class MetricNumbers:
    dataset: str
    points: tuple[Point, ...]
    # The first month the answer covered, held or not, so a window that slid
    # is told from a month that went missing.
    window_start: str = ""
    window_end: str = ""
    period: str = "12m"


@dataclass(frozen=True)
class Principal:
    id: str
    kind: str
    roles: tuple[str, ...]


@dataclass(frozen=True)
class Baseline:
    origin: str
    captured_at: str
    git_sha: str
    principal: Principal
    metrics: dict[str, MetricNumbers]
    no_series: tuple[str, ...] = ()
    unanswered: tuple[str, ...] = ()
    version: int = 1
    unanswered_reasons: dict[str, str] = field(default_factory=dict)
    # Optional so older files load; without it a rollback cannot be verified.
    served_run_id: str | None = None


def expected_seconds(metrics: int) -> int:
    return math.ceil(metrics * SECONDS_PER_METRIC)


def budget_seconds(metrics: int) -> int:
    # Room for every rate-limit wait, then the rest is reported unanswered.
    return 2 * expected_seconds(metrics) + 120


def unreadable(
    field: str,
    value: str | int,
    rule: str = "Use a readable version 1 baseline for this origin, with numbers, "
    "at most 500 metrics and none unanswered; never overwrite one.",
) -> RefusalError:
    return refuse(
        codes.VERIFY_BASELINE_UNREADABLE,
        rule,
        field=field,
        value=value,
        suggestion="Run mb verify-baseline --url URL "
        "--out .metrics_book/state/NEW_FILE.json before merging.",
    )


def period_days(periods: Iterable[str], field: str) -> list[str]:
    try:
        days = [calendar_date(period) for period in periods]
    except (TypeError, ValueError):
        raise unreadable(
            field, "invalid date", "Each period is a calendar date or its day's start."
        ) from None
    if len(days) != len(set(days)):
        raise unreadable(
            field, "duplicate day", "Each calendar day has at most one point."
        )
    return days


def validate_periods(metric: MetricNumbers, name: str) -> None:
    period_days((point.start for point in metric.points), f"{name}.points")
    for window_field in ("window_start", "window_end"):
        value = getattr(metric, window_field)
        if value:
            period_days([value], f"{name}.{window_field}")


def finite(value: str) -> bool:
    try:
        return math.isfinite(Decimal(value))
    except (InvalidOperation, OverflowError, ValueError):
        return False


def usable(baseline: Baseline) -> None:
    """A baseline that compares nothing, or leaves a metric out, must not pass."""
    if baseline.unanswered:
        error = unreadable(
            "unanswered",
            ",".join(baseline.unanswered),
            "Every metric must answer when a baseline is captured.",
        )
        error.details["unanswered_reasons"] = baseline.unanswered_reasons
        raise error
    for name, metric in baseline.metrics.items():
        validate_periods(metric, name)
    valid = all(
        finite(point.value)
        for metric in baseline.metrics.values()
        for point in metric.points
    )
    if not valid:
        raise unreadable("points", "non-finite", "Every number must be finite.")
    if not baseline.metrics:
        raise unreadable("metrics", 0, "A baseline holds at least one metric.")
    if not any(metric.points for metric in baseline.metrics.values()):
        raise unreadable("points", 0, "A baseline holds at least one closed month.")


def served_run(reply: dict[str, JsonValue]) -> str | None:
    """The served run an ops_rollback_current reply names: a run UUID or None."""
    run_id = reply["run_id"]
    if run_id is None or (isinstance(run_id, str) and RUN_ID.fullmatch(run_id)):
        return run_id
    raise unreadable(
        "served_run_id",
        str(run_id)[:120],
        "The API must name the served run as a lowercase run UUID or null.",
    )


def _object(value: JsonValue) -> dict[str, JsonValue]:
    assert isinstance(value, dict)
    return value


def _array(value: JsonValue) -> list[JsonValue]:
    assert isinstance(value, list)
    return value


def call(
    client: ApiClient,
    operation: str,
    parameters: dict[str, str] | None = None,
    path: dict[str, str] | None = None,
    *,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    deadline: float | None = None,
    pace: Callable[[], None] = lambda: None,
) -> dict[str, JsonValue]:
    """One GET, waiting out the API's own Retry-After while the budget allows."""
    deadline = clock() + budget_seconds(0) if deadline is None else deadline
    while True:
        if clock() >= deadline:
            raise unreadable("budget", 0, "The capture time budget was exhausted.")
        pace()
        try:
            reply = client.call(
                operation, path_parameters=path, parameters=parameters
            ).data
            return _object(reply)
        except RefusalError as error:
            if error.refusals[0].code != codes.REMOTE_RATE_LIMITED:
                raise
            wait = retry_delay(error.details.get("retry_after"))
            if clock() + wait > deadline:
                raise
            sleep(wait)


def capture(
    client: ApiClient,
    principal: Principal,
    *,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    progress: Callable[[str], None] = lambda message: None,
) -> Baseline:
    bootstrap = partial(
        call, client, sleep=sleep, clock=clock, deadline=clock() + budget_seconds(0)
    )
    doctor = bootstrap("ops_doctor")
    served = served_run(bootstrap("ops_rollback_current"))
    tree = bootstrap("list_catalog_tree")
    leaves = [
        _object(metric)
        for domain in _array(tree["domains"])
        for metric in _array(_object(domain)["metrics"])
    ]
    if len(leaves) > MAX_METRICS or tree["truncated"]:
        raise unreadable("metrics", len(leaves))
    expected, budget = expected_seconds(len(leaves)), budget_seconds(len(leaves))
    progress(
        f"Reading {len(leaves)} metrics at one every {SECONDS_PER_METRIC} seconds: "
        f"about {expected} seconds, giving up on the rest after {budget}."
    )
    metrics: dict[str, MetricNumbers] = {}
    no_series: list[str] = []
    unanswered: list[str] = []
    reasons: dict[str, str] = {}
    start = clock()
    deadline = start + budget
    ready = start
    request = partial(call, client, sleep=sleep, clock=clock, deadline=deadline)

    def pace_values() -> None:
        nonlocal ready
        lag = max(0, ready - clock())
        if clock() + lag >= deadline:
            raise unreadable("budget", 0, "The capture time budget was exhausted.")
        if lag:
            sleep(lag)
        ready = clock() + SECONDS_PER_METRIC

    for leaf in leaves:
        name, dataset = str(leaf["name"]), str(leaf["dataset"])
        try:
            detail = request("get_metric", None, {"name": name})
            values = detail["values"]
            if values is None:
                no_series.append(name)
                continue
            periods = _array(_object(values)["periods"])
            if not periods:
                raise unreadable("periods", 0, "The metric offers no periods.")
            period = "12m" if "12m" in periods else str(periods[-1])
            answer = request(
                "get_metric_values",
                {
                    "period": period,
                    "grain": "month",
                    "compare": "none",
                    "format": "json",
                    "breakdown": "none",
                },
                {"name": name},
                pace=pace_values,
            )
        except RefusalError as error:
            unanswered.append(name)
            reason = error.details.get("api_error", error.refusals[0].field)
            reasons[name] = f"{error.refusals[0].code}: {reason}"
            continue
        buckets = [
            _object(point)
            for series in _array(answer["series"])
            for point in _array(_object(series)["points"])
        ]
        days = period_days((str(point["start"]) for point in buckets), f"{name}.points")
        if buckets:
            last = date.fromisoformat(max(days))
            month = last.year * 12 + last.month - 12
            cutoff = date(month // 12, month % 12 + 1, 1).isoformat()
            buckets = [
                point
                for point, calendar_day in zip(buckets, days, strict=True)
                if calendar_day >= cutoff
            ]
        metrics[name] = MetricNumbers(
            dataset,
            tuple(
                Point(str(point["start"]), str(point["value"]))
                for point in buckets
                if point["partial"] is False and point["value"] is not None
            ),
            min(
                (str(point["start"]) for point in buckets if point["partial"] is False),
                default="",
            ),
            max(
                (str(point["start"]) for point in buckets if point["partial"] is False),
                default="",
            ),
            period,
        )
    final_doctor = call(client, "ops_doctor", sleep=sleep, clock=clock)
    if doctor["git_sha"] != final_doctor["git_sha"]:
        raise unreadable(
            "git_sha",
            f"{doctor['git_sha']} -> {final_doctor['git_sha']}",
            "The deployment must stay at one SHA throughout capture.",
        )
    final_served = served_run(
        call(client, "ops_rollback_current", sleep=sleep, clock=clock)
    )
    if served != final_served:
        raise unreadable(
            "served_run_id",
            f"{served} -> {final_served}",
            "The deployment must serve one run throughout capture.",
        )
    return Baseline(
        client.origin,
        datetime.now(UTC).isoformat(),
        str(doctor["git_sha"]),
        principal,
        metrics,
        tuple(no_series),
        tuple(unanswered),
        unanswered_reasons=reasons,
        served_run_id=served,
    )


def _kept_out_of_git(directory: Path, name: str) -> bool:
    if not any(
        (folder / ".git").exists() for folder in (directory, *directory.parents)
    ):
        return True
    try:
        done = subprocess.run(
            ["git", "-C", str(directory), "check-ignore", "-q", "--", name],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return done.returncode == 0


def _safe_parent(path: Path, field: str) -> None:
    parent = Path(os.path.abspath(path)).parent
    for folder in (parent, *parent.parents):
        if folder.is_symlink() or (folder.exists() and folder.stat().st_mode & 0o002):
            raise unreadable(
                field,
                str(path),
                "A baseline goes into real folders that others cannot write to.",
            )


def check_destination(path: Path) -> None:
    """Refuse a path that is taken, redirected, shared or not kept out of git."""
    target = Path(os.path.abspath(path))
    if target.exists() or target.is_symlink():
        raise unreadable("--out", str(path), "A baseline is never overwritten.")
    parent = target.parent
    _safe_parent(target, "--out")
    nearest = next(p for p in (parent, *parent.parents) if p.exists())
    if not _kept_out_of_git(nearest, str(target.relative_to(nearest))):
        raise unreadable(
            "--out",
            str(path),
            "A baseline holds business numbers and must sit where git ignores it.",
        )


def write(baseline: Baseline, path: Path) -> None:
    usable(baseline)
    check_destination(path)
    body = json.dumps(asdict(baseline), indent=2) + "\n"
    try:
        path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        descriptor = os.open(
            path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
        )
    except OSError:
        raise unreadable("--out", str(path)) from None
    try:
        with os.fdopen(descriptor, "w") as file:
            file.write(body)
    except OSError:
        path.unlink()
        raise unreadable("--out", str(path)) from None


def _text(value: object, pattern: re.Pattern[str] | None = None) -> str:
    if not isinstance(value, str) or (pattern and not pattern.fullmatch(value)):
        raise ValueError
    return value


def _list(value: object) -> list[object]:
    if not isinstance(value, list):
        raise ValueError
    return value


def _dict(value: object) -> dict[str, object]:
    if not isinstance(value, dict):
        raise ValueError
    return value


def _names(value: object) -> tuple[str, ...]:
    return tuple(_text(name) for name in _list(value))


def principal_of(value: object) -> Principal:
    who = _dict(value)
    return Principal(_text(who["id"]), _text(who["kind"]), _names(who["roles"]))


def _point(value: object) -> Point:
    point = _dict(value)
    number = _text(point["value"])
    if not finite(number):
        raise ValueError
    return Point(_text(point["start"], DATE), number)


def _metric(value: object) -> MetricNumbers:
    metric = _dict(value)
    return MetricNumbers(
        _text(metric["dataset"]),
        tuple(_point(point) for point in _list(metric["points"])),
        _text(metric["window_start"], WINDOW),
        _text(metric["window_end"], WINDOW),
        _text(metric["period"]),
    )


def read(path: Path) -> Baseline:
    _safe_parent(path, "--baseline")
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor) as file:
            status = os.fstat(file.fileno())
            if not stat.S_ISREG(status.st_mode) or status.st_mode & 0o077:
                raise unreadable(
                    "--baseline",
                    oct(status.st_mode & 0o777),
                    "A baseline is a regular file only its owner can read (0600).",
                )
            data = json.load(file)
        data = _dict(data)
        metrics = _dict(data["metrics"])
        if (
            type(data["version"]) is not int
            or data["version"] != 1
            or len(metrics) > MAX_METRICS
        ):
            raise ValueError
        baseline = Baseline(
            _text(data["origin"]),
            _text(data["captured_at"]),
            _text(data["git_sha"], GIT_SHA),
            principal_of(data["principal"]),
            {_text(name): _metric(each) for name, each in metrics.items()},
            _names(data["no_series"]),
            _names(data["unanswered"]),
            served_run_id=None
            if data.get("served_run_id") is None
            else _text(data["served_run_id"], RUN_ID),
        )
        usable(baseline)
        datetime.fromisoformat(baseline.captured_at)
        return baseline
    except (OSError, ValueError, KeyError, TypeError, InvalidOperation, RecursionError):
        raise unreadable("--baseline", str(path)) from None
