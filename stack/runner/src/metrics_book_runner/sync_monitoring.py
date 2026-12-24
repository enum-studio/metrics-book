"""Rebuild sync health without retaining delivery or observer state.

The dispatcher calls observe_syncs every 60 seconds, with its own last progress
time. It must serialize private-state observations with the uid-1003 sync lane.
No observation authorizes admission, retries, warehouse reads or delivery.
"""

import json
import os
import subprocess
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from datetime import datetime

import psycopg

from metrics_book.project.syncs import SyncDefinition
from metrics_book.remote import JsonObject
from metrics_book_runner.identity import sync_command
from metrics_book_runner.lock import take_sync_lock
from metrics_book_runner.protection import SyncObservation
from metrics_book_runner.records import Connection
from metrics_book_runner.report import monitoring_headers, send
from metrics_book_runner.sync_control import RunFact, delivery_facts

OBSERVATION_INTERVAL_SECONDS = 60
OBSERVATION_TTL_SECONDS = 120
OBSERVER_LOCK_WAIT_SECONDS = 4


class SyncObservationError(Exception):
    pass


@dataclass(frozen=True)
class SyncHealth:
    observed_at: datetime
    dispatcher_observed_at: datetime
    available: bool
    failures: int = 0
    pending: int = 0
    possible_ambiguity: int = 0
    quota_refusals: int = 0
    next_deadline: datetime | None = None


def read_facts(connection: Connection, name: str) -> tuple[tuple[RunFact, ...], int]:
    rows = connection.execute(
        """select r.id::text, r.status, coalesce(s.detail->'load_ids','[]'),
            coalesce(s.detail->>'code'='sync.result_failed',false),
            case when j.args->'dry_run'='true'::jsonb then 'preview'
                else coalesce(j.args->>'mode','run') end, j.args->>'failed_run_id',
            (s.detail->>'attempted_requests')::integer,
            extract(epoch from r.started_at), s.detail->>'outcome'
        from run r join job_request j on j.run_id=r.id
        left join run_step s on s.run_id=r.id
            and s.kind in ('sync_extract','sync_send')
        where j.job='sync' and j.args->>'sync_name'=%s
            and r.started_at >= coalesce((
                select max(done.started_at) from run done
                join job_request request on request.run_id=done.id
                where request.job='sync' and request.args->>'sync_name'=%s
                    and done.status='passed'
                    and coalesce(request.args->>'mode','run') in ('run','resume')
            ), '-infinity'::timestamptz)
        order by r.started_at, r.id, s.id limit 1025""",
        (name, name),
    ).fetchall()
    if len(rows) > 1024:
        raise SyncObservationError("sync_observation_bound")
    refusal_row = connection.execute(
        """select count(distinct r.id) from run r
        join job_request j on j.run_id=r.id join run_step s on s.run_id=r.id
        where j.job='sync' and j.args->>'sync_name'=%s
            and r.started_at > clock_timestamp() - interval '24 hours'
            and s.kind in ('sync_extract','sync_send')
            and s.detail->>'code'='sync.quota_exceeded'""",
        (name,),
    ).fetchone()
    assert refusal_row is not None
    return (
        tuple(
            RunFact(
                row[0],
                row[1],
                tuple(row[2]),
                row[3],
                row[4],
                row[5],
                row[6],
                float(row[7]),
                row[8],
            )
            for row in rows
        ),
        refusal_row[0],
    )


def unresolved(facts: Sequence[RunFact], state: SyncObservation) -> bool:
    discarded = {
        fact.failed_run_id
        for fact in facts
        if fact.mode == "discard" and fact.status == "passed"
    }
    return (
        state.pending
        or state.possible_ambiguity
        or any(
            fact.status == "failed"
            and fact.mode in {"run", "resume"}
            and fact.run_id not in discarded
            for fact in delivery_facts(facts)
        )
    )


def due_deadline(
    connection: Connection,
    definition: SyncDefinition,
    definition_digest: str,
    git_sha: str,
) -> datetime | None:
    if definition.trigger != "after_publish":
        return None
    row = connection.execute(
        """with live as (
            select s.run_id, r.git_sha,
                s.started_at + s.wall_ms * interval '1 millisecond' as at
            from run_step s join run r on r.id=s.run_id
            where s.kind='publish' and s.status='passed'
                and r.trigger<>'bench'
            order by s.started_at desc, s.id desc limit 1
        ), deadlines as (select greatest(live.at, (
            select last_started_at + make_interval(secs => %s)
            from public.sync_quota_observation(%s)
        )) + make_interval(secs => %s) as deadline from live
        where live.git_sha=%s and not exists(select from run_step undo
            where undo.kind='rollback' and undo.status='passed'
                and undo.started_at > live.at)
        and not exists(select from job_request request join run done
            on done.id=request.run_id where request.job='sync'
                and request.args->>'sync_name'=%s
                and request.args->>'definition_digest'=%s
                and request.args->>'source_run_id'=live.run_id::text
                and coalesce(request.args->>'mode','run') in ('run','resume','discard')
                and coalesce(request.args->>'dry_run','false')='false'
                and done.status in ('passed','failed'))
        union all
        select r.started_at + make_interval(secs => %s)
        from run r join job_request j on j.run_id=r.id
        where j.job='sync' and j.args->>'sync_name'=%s
            and j.args->>'definition_digest'=%s and r.status='running'
            and coalesce(j.args->>'mode','run') in ('run','resume')
        ) select min(deadline) from deadlines""",
        (
            definition.limits.min_interval_seconds,
            definition.name,
            definition.limits.timeout_seconds + OBSERVATION_INTERVAL_SECONDS,
            git_sha,
            definition.name,
            definition_digest,
            definition.limits.timeout_seconds + OBSERVATION_INTERVAL_SECONDS,
            definition.name,
            definition_digest,
        ),
    ).fetchone()
    return None if row is None else row[0]


def observe_private_state(
    uri: str, name: str, facts: Sequence[RunFact]
) -> SyncObservation:
    request = json.dumps({"facts": [asdict(fact) for fact in facts]}).encode()
    if len(request) > 16384:
        raise SyncObservationError("sync_observation_bound")
    result = subprocess.run(
        sync_command("metrics_book_runner.protection", ["observe", uri, name]),
        input=request,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env={"PATH": "/usr/bin:/bin", "RUNTIME__DLTHUB_TELEMETRY": "false"},
        timeout=10,
        check=False,
    )
    if result.returncode or len(result.stdout) > 4096:
        raise SyncObservationError("sync_observation_unavailable")
    raw = json.loads(result.stdout)
    expected = {
        "pending": bool,
        "extracted_packages": int,
        "normalized_packages": int,
        "completed_packages": int,
        "bytes": int,
        "possible_ambiguity": bool,
    }
    if (
        not isinstance(raw, dict)
        or raw.keys() != expected.keys()
        or any(type(raw[key]) is not kind for key, kind in expected.items())
        or any(raw[key] < 0 for key, kind in expected.items() if kind is int)
    ):
        raise SyncObservationError("sync_observation_invalid")
    return SyncObservation(**raw)


def observe_syncs(
    connection: Connection,
    definitions: Sequence[SyncDefinition],
    *,
    state_uri: str,
    definition_digest: str,
    git_sha: str,
    now: datetime,
    dispatcher_observed_at: datetime,
) -> SyncHealth:
    failures = pending = ambiguity = refusals = 0
    deadlines = []
    available = True
    try:
        for definition in definitions:
            if not take_sync_lock(connection):
                available = False
                continue
            try:
                facts, quota_refusals = read_facts(connection, definition.name)
                state = observe_private_state(state_uri, definition.name, facts)
                failures += unresolved(facts, state)
                pending += state.pending
                ambiguity += state.possible_ambiguity
                refusals += quota_refusals
                deadline = due_deadline(
                    connection, definition, definition_digest, git_sha
                )
                if deadline is not None:
                    deadlines.append(deadline)
            finally:
                connection.execute("select pg_advisory_unlock_all()")
    except (
        OSError,
        ValueError,
        TypeError,
        psycopg.Error,
        subprocess.TimeoutExpired,
        SyncObservationError,
    ):
        # A partial observation cannot clear a failure of an unread sync.
        return SyncHealth(now, dispatcher_observed_at, False)
    if not available:
        return SyncHealth(now, dispatcher_observed_at, False)
    return SyncHealth(
        now,
        dispatcher_observed_at,
        True,
        failures,
        pending,
        ambiguity,
        refusals,
        min(deadlines) if deadlines else None,
    )


def health_metrics(health: SyncHealth, now: datetime) -> str:
    fresh = (
        health.available
        and 0 <= (now - health.observed_at).total_seconds() <= OBSERVATION_TTL_SECONDS
    )
    deadline = (
        health.next_deadline.timestamp() if health.next_deadline is not None else "+Inf"
    )
    values = {
        "job_exit_code": int(health.failures > 0),
        "job_next_deadline_timestamp_seconds": deadline,
        "metrics_book_sync_pending": health.pending,
        "metrics_book_sync_possible_ambiguity": health.possible_ambiguity,
        "metrics_book_sync_quota_refusals": health.quota_refusals,
    }
    lines = [
        f'{key}{{job="sync"}} {value if fresh else "NaN"}'
        for key, value in values.items()
    ]
    lines.extend(
        [
            f'metrics_book_sync_observer_failed{{job="sync"}} {int(not fresh)}',
            'metrics_book_sync_observed_timestamp_seconds{job="sync"} '
            f"{health.observed_at.timestamp():.3f}",
            'job_schedule_observed_timestamp_seconds{job="sync"} '
            f"{health.dispatcher_observed_at.timestamp():.3f}",
        ]
    )
    return "\n".join(lines) + "\n"


def report_sync_health(
    health: SyncHealth, environ: Mapping[str, str], now: datetime
) -> None:
    if origin := environ.get("VICTORIAMETRICS_URL"):
        send(
            "VICTORIAMETRICS_URL",
            origin,
            path="/api/v1/import/prometheus",
            content=health_metrics(health, now),
            headers=monitoring_headers(environ),
        )
    if (origin := environ.get("GATUS_URL")) and (token := environ.get("GATUS_TOKEN")):
        healthy = (
            health.available
            and health.failures == 0
            and 0 <= (now - health.observed_at).total_seconds() <= 120
            and 0 <= (now - health.dispatcher_observed_at).total_seconds() <= 120
            and (health.next_deadline is None or now <= health.next_deadline)
        )
        send(
            "GATUS_URL",
            origin,
            path="/api/v1/endpoints/jobs_sync/external?success="
            + ("true" if healthy else "false"),
            content="",
            headers={"Authorization": "Bearer " + token},
        )


def report_action_lane(environ: Mapping[str, str], *, stopped: bool) -> None:
    """A gauge of its own: the sync lane reports on every pass and would clear a
    stopped action lane from one they shared."""
    if origin := environ.get("VICTORIAMETRICS_URL"):
        send(
            "VICTORIAMETRICS_URL",
            origin,
            path="/api/v1/import/prometheus",
            content='metrics_book_action_lane_stopped{job="actions"} '
            f"{int(stopped)}\n",
            headers=monitoring_headers(environ),
        )


@contextmanager
def local_sync_status(
    connection: Connection, state_uri: str, *, origin: str
) -> Iterator[None]:
    """Attach trusted host observation to the CLI after its API authorization."""
    from metrics_book.ops.sync import local_observer
    from metrics_book.remote.config import resolve_origin
    from metrics_book_runner.lock import SYNC_LOCK
    from metrics_book_runner.protection import observe_sync_state
    from metrics_book_runner.sync_preview import SyncRefusedError

    trusted_origin = resolve_origin(origin)

    def observe(name: str, requested_origin: str) -> JsonObject:
        if requested_origin != trusted_origin:
            raise SyncRefusedError("sync.unavailable", field="url")
        try:
            # Four seconds fits inside the observer's eight-second alarm after
            # its two-second connect. Idle worker reads release between syncs;
            # a run or one slow read can still keep the lane busy.
            if not take_sync_lock(connection, OBSERVER_LOCK_WAIT_SECONDS):
                raise SyncRefusedError("sync.busy")
            try:
                facts, _ = read_facts(connection, name)
                state = (
                    observe_sync_state(
                        state_uri,
                        name,
                        [fact.status for fact in facts],
                        facts=facts,
                    )
                    if os.geteuid() == 1003
                    else observe_private_state(state_uri, name, facts)
                )
                return {
                    "pending": state.pending,
                    "ambiguous": state.possible_ambiguity,
                    "possible_ambiguity": state.possible_ambiguity,
                    "extracted_packages": state.extracted_packages,
                    "normalized_packages": state.normalized_packages,
                    "completed_packages": state.completed_packages,
                    "bytes": state.bytes,
                    "observed": True,
                    "reason": None,
                }
            finally:
                connection.execute(
                    "select pg_advisory_unlock(hashtext(%s))", (SYNC_LOCK,)
                )
        except (
            SyncObservationError,
            psycopg.Error,
            OSError,
            ValueError,
            TypeError,
            subprocess.TimeoutExpired,
        ):
            raise SyncRefusedError("sync.unavailable") from None

    token = local_observer.set(observe)
    try:
        yield
    finally:
        local_observer.reset(token)
