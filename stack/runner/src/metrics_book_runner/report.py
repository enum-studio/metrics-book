"""Tells monitoring how each run ended, when the stack runs monitoring.

VICTORIAMETRICS_URL and GATUS_URL are unset until Phase 7, and each report is
sent only when its variable is set. A report that fails is said on stderr and
does not change the run: the run is already recorded in Postgres, which is
where its result lives.
"""

import asyncio
import base64
import sys
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime

import httpx

from metrics_book.project.jobs import JOB_NAMES as JOB_NAMES
from metrics_book.project.jobs import reviewed_job as reviewed_job
from metrics_book_runner.records import Connection, Finished

# skipped is EX_TEMPFAIL: nothing failed, and a later run may take the lock.
EXIT_CODES: Mapping[Finished, int] = {"passed": 0, "failed": 1, "skipped": 75}
TIMEOUT_SECONDS = 10
STEP_KINDS = (
    "dlt_pipeline",
    "dlt_resource",
    "dbt_build",
    "dbt_model",
    "publish",
    "rollback",
    "prepare_serving",
    "lineage",
    "embed",
    "preview",
)


# The step a chain records as skipped when it was asked to load no source.
LOAD_STEP = "load"


@dataclass(frozen=True)
class StepSummary:
    kind: str
    wall_ms: int
    cpu_ms: int | None
    peak_rss_bytes: int | None
    rows: int | None


@dataclass(frozen=True)
class Outcome:
    job: str
    run_id: str
    status: Finished
    started_at: datetime
    finished_at: datetime
    error: str | None
    steps: tuple[StepSummary, ...] = ()
    scheduled_at: datetime | None = None
    # It was asked to load no source (chain.py, skip_load).
    skipped_load: bool = False

    @property
    def duration_seconds(self) -> float:
        return (self.finished_at - self.started_at).total_seconds()

    @property
    def exit_code(self) -> int:
        return EXIT_CODES[self.status]


def report(outcome: Outcome, environ: Mapping[str, str]) -> None:
    if outcome.skipped_load and outcome.status == "passed":
        # It says nothing of whether the sources load, so it must neither clear
        # the alert of a chain that failed loading nor count as its success.
        return
    outcome = replace(outcome, job=reviewed_job(outcome.job, environ))
    if victoria_metrics := environ.get("VICTORIAMETRICS_URL"):
        send(
            "VICTORIAMETRICS_URL",
            victoria_metrics,
            path="/api/v1/import/prometheus",
            content=metrics(outcome),
            headers=monitoring_headers(environ),
        )
    if (
        (gatus := environ.get("GATUS_URL"))
        and outcome.status != "skipped"
        and outcome.job != "sync"
    ):
        # A skip is not evidence either way; Gatus's heartbeat notices a job
        # that keeps being skipped.
        token = environ.get("GATUS_TOKEN")
        if not token:
            print("mbr: GATUS_URL is set and GATUS_TOKEN is not;", file=sys.stderr)
            print("mbr: this run is not reported to Gatus.", file=sys.stderr)
            return
        send(
            "GATUS_URL",
            gatus,
            path=gatus_url("", outcome),
            content="",
            headers={"Authorization": f"Bearer {token}"},
        )


def monitoring_headers(environ: Mapping[str, str]) -> dict[str, str]:
    password = environ.get("VICTORIAMETRICS_PASSWORD")
    if password is None:
        return {}
    credential = base64.b64encode(("metrics_book:" + password).encode()).decode()
    return {"Authorization": "Basic " + credential}


def metrics(outcome: Outcome) -> str:
    """Prometheus text format, which VictoriaMetrics' import endpoint reads."""
    label = f'{{job="{outcome.job}"}}'
    lines = [f"job_duration_seconds{label} {outcome.duration_seconds:.3f}"]
    # Sync health is the aggregate of all enabled deliveries, rebuilt by the observer.
    if outcome.job != "sync":
        lines.append(f"job_exit_code{label} {outcome.exit_code}")
    if outcome.status == "passed" and outcome.job != "sync":
        timestamp = outcome.finished_at.timestamp()
        lines.append(f"job_last_success_timestamp_seconds{label} {timestamp:.3f}")
    for kind in STEP_KINDS:
        steps = [step for step in outcome.steps if step.kind == kind]
        if not steps:
            continue
        scope = f'{{job="{outcome.job}",kind="{kind}"}}'
        values: Mapping[str, Sequence[int | float]] = {
            "wall_seconds": [step.wall_ms / 1000 for step in steps],
            "cpu_seconds": [
                step.cpu_ms / 1000 for step in steps if step.cpu_ms is not None
            ],
            "peak_rss_bytes": [
                step.peak_rss_bytes for step in steps if step.peak_rss_bytes is not None
            ],
            "rows": [
                step.rows
                for step in steps
                if step.rows is not None and kind in ("dlt_resource", "dbt_model")
            ],
        }
        for measurement, samples in values.items():
            if samples:
                value = (
                    max(samples) if measurement == "peak_rss_bytes" else sum(samples)
                )
                formatted = (
                    f"{value:.3f}" if measurement.endswith("seconds") else str(value)
                )
                lines.append(f"metrics_book_job_step_{measurement}{scope} {formatted}")
    return "\n".join(lines) + "\n"


def gatus_url(base: str, outcome: Outcome) -> str:
    """Gatus's external endpoint for this job: group jobs, named after the job."""
    query = httpx.QueryParams(
        success="true" if outcome.status == "passed" else "false",
        duration=f"{outcome.duration_seconds:.3f}s",
    )
    key = "jobs_" + outcome.job.replace("_", "-")
    return f"{base.rstrip('/')}/api/v1/endpoints/{key}/external?{query}"


def measured_steps(connection: Connection, run_id: str) -> tuple[StepSummary, ...]:
    # Union intervals within each kind. Parent and leaf scopes stay separate;
    # summing overlapping model/resource wall times invents elapsed time.
    rows = connection.execute(
        """with measured as (
            select kind, started_at,
                started_at + wall_ms * interval '1 millisecond' as ended_at,
                cpu_ms, peak_rss_bytes, rows
            from run_step where run_id = %s and kind = any(%s)
                and status <> 'skipped'
        ), timeline as (
            select *, max(ended_at) over (partition by kind
                order by started_at, ended_at rows between unbounded preceding
                and 1 preceding) as covered_until from measured
        ) select kind, round(sum(extract(epoch from greatest(interval '0',
                ended_at - greatest(started_at, covered_until)))) * 1000)::bigint,
            sum(cpu_ms)::bigint, max(peak_rss_bytes),
            case when kind in ('dlt_resource', 'dbt_model') then sum(rows)::bigint end
        from timeline group by kind order by kind""",
        (run_id, list(STEP_KINDS)),
    ).fetchall()
    return tuple(StepSummary(*row) for row in rows)


def send(
    variable: str, origin: str, *, path: str, content: str, headers: Mapping[str, str]
) -> None:
    try:
        base = httpx.URL(origin)
        service = "gatus" if variable == "GATUS_URL" else "victoriametrics"
        if (
            base.scheme not in ("http", "https")
            or base.host not in (service, "localhost", "127.0.0.1", "::1")
            or base.username
            or base.password
            or base.query
            or base.fragment
            or base.path != "/"
            or str(base).rstrip("/") != origin.rstrip("/")
        ):
            raise ValueError("invalid origin")
        asyncio.run(deliver(f"{str(base).rstrip('/')}{path}", content, headers))
    except (ValueError, httpx.InvalidURL):
        problem = "invalid origin"
    except httpx.HTTPStatusError as error:
        problem = f"it answered {error.response.status_code}"
    except (httpx.HTTPError, TimeoutError) as error:
        # Its type, not its text: the text holds the URL, which may carry
        # credentials in its user part.
        problem = type(error).__name__
    else:
        return
    print(
        f"mbr: reporting to {variable} failed ({problem}); the run is recorded, "
        "and only this report is lost.",
        file=sys.stderr,
    )


async def deliver(url: str, content: str, headers: Mapping[str, str]) -> None:
    # The outer deadline also bounds trickled headers and consecutive phases.
    # No response body is needed, so an unbounded body is never read.
    async with (
        asyncio.timeout(TIMEOUT_SECONDS),
        httpx.AsyncClient(
            trust_env=False, follow_redirects=False, timeout=TIMEOUT_SECONDS
        ) as client,
        client.stream("POST", url, content=content, headers=headers) as response,
    ):
        response.raise_for_status()
