"""The two core lanes that send: syncs with notifications, and actions.

Startup is wired only by the release preflight.
"""

import os
import sys
from typing import TYPE_CHECKING

from metrics_book.project.syncs import SyncDefinition
from metrics_book_runner.records import Connection

if TYPE_CHECKING:
    import subprocess
    from pathlib import Path

    from metrics_book.project import Project
    from metrics_book.project.action_kinds import DeclaredAction
    from metrics_book_runner.context import JobContext
    from metrics_book_runner.records import Request


def enqueue_publish(
    connection: Connection, definition: SyncDefinition, digest: str, git_sha: str
) -> bool:
    if definition.trigger != "after_publish":
        return False
    row = connection.execute(
        """with live as (
            select run_step.run_id, run.git_sha,
                run_step.started_at+run_step.wall_ms*interval '1 millisecond' as at
            from run_step inner join run on run.id=run_step.run_id
            where run_step.kind='publish' and run_step.status='passed'
                and run.trigger!='bench'
            order by run_step.started_at desc,run_step.id desc limit 1
        ) insert into job_request(job,args,trigger,requested_by)
        select 'sync', jsonb_build_object('sync_name',%s::text,
            'definition_digest',%s::text,'source_run_id',live.run_id::text),
            'schedule','sync worker' from live
        where live.git_sha=%s and not exists(
            select from run_step as rollback_step inner join run as rollback_run
                on rollback_run.id=rollback_step.run_id
            where rollback_step.kind='rollback' and rollback_step.status='passed'
                and rollback_run.trigger!='bench' and rollback_step.started_at>=live.at)
        and not exists(select from job_request
            left join run on run.id=job_request.run_id
            where job_request.job='sync' and job_request.args->>'sync_name'=%s
                and coalesce(job_request.args->>'mode','run') in ('run','resume')
                and (job_request.taken_at is null or run.status='running'
                    or run.started_at>clock_timestamp()-make_interval(secs=>%s)))
        and not exists(select from public.sync_quota_observation(%s)
            where last_started_at>clock_timestamp()-make_interval(secs=>%s))
        on conflict do nothing returning id""",
        (
            definition.name,
            digest,
            git_sha,
            definition.name,
            definition.limits.min_interval_seconds,
            definition.name,
            definition.limits.min_interval_seconds,
        ),
    ).fetchone()
    return row is not None


def child_environment(
    context: "JobContext", name: str, *, destination: bool = True
) -> dict[str, str]:
    from metrics_book.secrets import load_manifest
    from metrics_book_runner.context import (
        SYNC_ACCESS_NAMES,
        SYNC_MASKING_NAMES,
        SYNC_READER_NAMES,
        SyncEnvironmentPolicy,
    )
    from metrics_book_runner.warehouses import (
        child_environment as warehouse_environment,
    )

    declared = {s.name for s in load_manifest(context.project.root).secrets}
    reader = warehouse_environment(context.project.stack.warehouse, "sync", declared)
    # The masking key reaches the sync child only when it is set: a sync
    # without a keyed mask needs none, and one with it refuses without it.
    context.sync_environment = SyncEnvironmentPolicy(
        SYNC_ACCESS_NAMES,
        reader.inherited & SYNC_READER_NAMES,
        frozenset(name for name in SYNC_MASKING_NAMES if os.environ.get(name)),
    )
    environment = context._step_environment(
        name, "sync", {"RUNTIME__DLTHUB_TELEMETRY": "false"}
    )
    return {
        key: value
        for key, value in environment.items()
        if destination or not key.startswith("DESTINATION__")
    }


def run_request(
    connection: Connection,
    project: "Project",
    request: "Request",
    git_sha: str,
    state_uri: str,
) -> None:
    import json
    import os
    import subprocess
    import threading
    import time
    from dataclasses import asdict
    from datetime import UTC, datetime

    from metrics_book_runner import records
    from metrics_book_runner.artifacts import build_evidence, read_bytes, root_directory
    from metrics_book_runner.context import JobContext, LockLost
    from metrics_book_runner.descendants import stop_other_processes
    from metrics_book_runner.identity import start_sync
    from metrics_book_runner.lock import holds_run_locks
    from metrics_book_runner.sync_monitoring import (
        SyncHealth,
        read_facts,
        report_sync_health,
    )
    from metrics_book_runner.sync_preview import SyncRefusedError

    started, clock = datetime.now(UTC), time.monotonic()
    context = JobContext(
        connection=connection,
        run_id=request.run_id,
        project=project,
        git_sha=git_sha,
        args=request.args,
        secret_values=(),
    )
    detail: dict[str, object] = {
        "source_run_id": request.args["source_run_id"],
        "definition_digest": request.args["definition_digest"],
    }
    status: records.Finished = "failed"
    child = None
    try:
        definition = next(
            (s for s in project.syncs if s.name == request.args["sync_name"]), None
        )
        if definition is None:
            raise SyncRefusedError("sync.definition_changed")
        detail.update(
            principal=definition.principal, adapter=definition.destination.adapter
        )
        from metrics_book.definition_digest import definition_digest

        if request.args["definition_digest"] != definition_digest(project.root):
            raise SyncRefusedError(
                "sync.definition_changed",
                suggestion="Wait for a publish from the deployed commit, then rerun.",
                reason="definition_digest",
            )
        source = str(request.args["source_run_id"])
        _, built, sha, _, _, digest, trigger = build_evidence(context, source)
        if built != "passed" or sha != git_sha or trigger == "bench" or digest is None:
            raise SyncRefusedError("sync.snapshot_unavailable")
        with root_directory(context) as root:
            evidence = read_bytes(root, source + ".json", private=True)
        facts, _ = read_facts(connection, definition.name)
        payload = {
            **request.args,
            "mode": request.args.get("mode", "run"),
            "root": str(project.root),
            "git_sha": git_sha,
            "invocation_run_id": request.run_id,
            "state_uri": state_uri,
            "evidence": evidence.decode(),
            "facts": [asdict(f) for f in facts if f.run_id != request.run_id],
            "marts_uri": os.environ.get("MARTS_URI", ""),
        }
        environment = child_environment(
            context,
            definition.name,
            destination=payload["mode"] in {"run", "resume"},
        )
        if not holds_run_locks(connection, request.run_id):
            raise LockLost("sync")
        child = start_sync(state_uri=state_uri, environment=environment)
        data: bytes | None = json.dumps(payload).encode()
        observed = clock
        while True:
            if not holds_run_locks(connection, request.run_id):
                raise LockLost("sync")
            if time.monotonic() - clock >= definition.limits.timeout_seconds:
                raise SyncRefusedError("sync.deadline")
            if time.monotonic() - observed >= 60:
                # Private dlt observations wait for quiescence. Keep dispatcher
                # progress fresh and expose unavailable state during long work.
                now = datetime.now(UTC)
                threading.Thread(
                    target=report_sync_health,
                    args=(SyncHealth(now, now, False), os.environ, now),
                    daemon=True,
                ).start()
                observed = time.monotonic()
            try:
                output, _ = child.communicate(data, timeout=0.25)
                break
            except subprocess.TimeoutExpired:
                data = None
        if child.returncode or len(output) > 16384:
            raise SyncRefusedError("sync.unavailable")
        result = json.loads(output)
        status = "passed" if result["status"] == "passed" else "failed"
        detail.update(result["detail"])
    except SyncRefusedError as error:
        detail["code"] = error.code
        detail["refusal_reason"] = error.reason
    except LockLost:
        detail["code"] = "sync.lock_lost"
        raise
    except Exception as error:
        detail["code"] = "sync.unavailable"
        detail["cause"] = type(error).__name__
        print(f"mbr: sync failed ({type(error).__name__})", file=sys.stderr)
    finally:
        if child is not None:
            cleanup = stop_other_processes(lane="sync")
            if not cleanup.quiescent:
                records.finish_run(
                    connection,
                    request.run_id,
                    "failed",
                    "sync_lane_not_quiescent",
                    release_locks=False,
                )
                from metrics_book_runner.cli import park_lane

                park_lane("sync")
        records.insert_step(
            connection,
            run_id=request.run_id,
            name=str(request.args["sync_name"]),
            kind="sync_extract"
            if request.args.get("mode") == "preview"
            else "sync_send",
            started_at=started,
            wall_ms=round((time.monotonic() - clock) * 1000),
            status=status,
            detail=detail,
        )
        records.finish_run(
            connection,
            request.run_id,
            status,
            str(detail.get("code")) if status == "failed" else None,
            release_locks=False,
        )


def handler_of(root: "Path", action: object) -> "DeclaredAction | None":
    """The action of a queued send, where the deployed files give it a handler. The
    sender reads them again and says what is wrong with them."""
    from metrics_book.project import ProjectError
    from metrics_book.project.action_kinds import load_declared_action

    try:
        declared = load_declared_action(root, str(action))
    except (ValueError, OSError, ProjectError):
        return None
    return declared if declared.handler is not None else None


def wait_for_sender(
    child: "subprocess.Popen[bytes]", request: bytes, seconds: int
) -> None:
    """Wait for an action's sender, and say each minute that the lane works. A handler
    may run an hour; until it ends, the last word after a restart is "stopped"."""
    import subprocess
    import threading

    from metrics_book_runner.sync_monitoring import (
        OBSERVATION_INTERVAL_SECONDS,
        report_action_lane,
    )

    data: bytes | None = request
    while True:
        wait = min(seconds, OBSERVATION_INTERVAL_SECONDS)
        try:
            child.communicate(data, timeout=wait)
            return
        except subprocess.TimeoutExpired:
            seconds -= wait
            if seconds <= 0:
                raise
        data = None
        # In a thread, so a slow metrics store never holds up the end of the wait.
        threading.Thread(
            target=report_action_lane,
            args=(os.environ,),
            kwargs={"stopped": False},
            daemon=True,
        ).start()


def run_action(project: "Project") -> bool:
    import json
    import subprocess

    import psycopg

    from metrics_book.project.connection_origins import (
        VARIABLE as CONNECTION_ORIGINS,
    )
    from metrics_book.project.writes import action_apps
    from metrics_book_runner.action_lane import DEPLOYMENT, next_pending
    from metrics_book_runner.context import action_environment
    from metrics_book_runner.descendants import stop_other_processes
    from metrics_book_runner.identity import start_handler, start_sync

    with psycopg.connect(
        os.environ["SYNC_GRANT_DATABASE_URL"],
        autocommit=True,
        connect_timeout=2,
        options="-c statement_timeout=1500ms -c lock_timeout=500ms",
    ) as connection:
        pending = next_pending(connection)
        if pending is None:
            return False
        send_id, name = pending
        row = connection.execute(
            "select action from public.action_send_pending where id=%s", (send_id,)
        ).fetchone()
    declared = handler_of(project.root, row[0]) if row is not None else None
    request: dict[str, object] = {"root": str(project.root), "send_id": send_id}
    if name in action_apps(project.root):
        request["deployment"] = {
            each: os.environ[each] for each in DEPLOYMENT if each in os.environ
        }
    elif origins := os.environ.get(CONNECTION_ORIGINS):
        request["deployment"] = {CONNECTION_ORIGINS: origins}
    ends: dict[str, int] = {}
    handler_seconds = 0
    others: tuple[str, ...] = ()
    if declared is not None:
        handler_seconds = declared.limits.timeout_seconds
        others = declared.connections
        # Two one-way pipes. The sender gets one end of each, the handler the other.
        ends["handler_in"], ends["sender_out"] = os.pipe()
        ends["sender_in"], ends["handler_out"] = os.pipe()
        request["handler"] = [ends["sender_in"], ends["sender_out"]]
    failed = False
    try:
        child = start_sync(
            environment=action_environment(project, name, os.environ, others),
            action=True,
            pass_fds=(ends["sender_in"], ends["sender_out"]) if ends else (),
        )
        if ends:
            start_handler(ends["handler_in"], ends["handler_out"])
            # Held here they would keep the pipe open after either side is gone.
            while ends:
                os.close(ends.popitem()[1])
        wait_for_sender(child, json.dumps(request).encode(), 15 + handler_seconds)
        failed = child.returncode != 0
    except subprocess.TimeoutExpired:
        # Do not retry a child which may already have consumed its send grant.
        failed = True
        sys.stderr.write("mbr: action_send_timeout\n")
    finally:
        while ends:
            os.close(ends.popitem()[1])
        # Whatever the handler does, it ends here at the latest.
        cleanup = stop_other_processes(lane="actions", handler=declared is not None)
        if not cleanup.quiescent:
            from metrics_book_runner.cli import park_lane

            park_lane("actions")
    if failed:
        with psycopg.connect(
            os.environ["SYNC_GRANT_DATABASE_URL"],
            autocommit=True,
            connect_timeout=2,
            options="-c statement_timeout=1500ms -c lock_timeout=500ms",
        ) as connection:
            try:
                connection.execute(
                    "select public.action_send_finish(%s,'failed','sender_failed')",
                    (send_id,),
                )
            except psycopg.errors.NoDataFound:
                # A completed child or one that never took authority needs no repair.
                return True
    return True


def run_notification(project: "Project", state_uri: str) -> None:
    import json
    import subprocess

    from metrics_book_runner.context import notification_environment
    from metrics_book_runner.descendants import stop_other_processes
    from metrics_book_runner.identity import start_sync

    child = start_sync(
        state_uri=state_uri,
        environment=notification_environment(project, os.environ),
        notification=True,
    )
    try:
        child.communicate(
            json.dumps(
                {
                    "root": str(project.root),
                    "public_base_url": os.environ["PUBLIC_BASE_URL"],
                }
            ).encode(),
            timeout=20,
        )
        if child.returncode != 0:
            sys.stderr.write("mbr: notification_delivery_failed\n")
    except subprocess.TimeoutExpired:
        # The take is single-use. Never retry an uncertain send.
        sys.stderr.write("mbr: notification_delivery_timeout\n")
    finally:
        if not stop_other_processes(lane="sync").quiescent:
            from metrics_book_runner.cli import park_lane

            park_lane("sync")


def report_connection_origins(root: "Path") -> None:
    """Says once, as the lane starts, why nothing would leave under
    CONNECTION_ORIGINS. Each send still reads the variable and ends itself."""
    from metrics_book.project import ProjectError
    from metrics_book.project.connection_operations import (
        connection_origins_in_use,
        load_connection_operation,
    )
    from metrics_book.project.writes import read_writes

    try:
        moved = connection_origins_in_use(root)
    except ProjectError as error:
        # The parser's message holds no address.
        sys.stderr.write(f"mbr: {error}\n")
        return
    for definition in read_writes(root, "connections"):
        if definition.name not in moved:
            continue
        try:
            load_connection_operation(
                root, definition.name, definition.document["allow"][0]["operation"]
            )
        except (ProjectError, ValueError) as error:
            sys.stderr.write(f"mbr: CONNECTION_ORIGINS: {definition.name}: {error}\n")


def work_actions(project: "Project") -> None:
    """Send what the api queued for actions, one at a time.

    A lane of its own, so a person who waits for a send never waits for a sync. One
    consumer: `run_action` ends the send of a child it lost, which with two could be
    the send the other is making.
    """
    import time

    import psycopg

    from metrics_book_runner.cli import park_lane, stoppable
    from metrics_book_runner.descendants import lane_processes
    from metrics_book_runner.lock import take_action_lock
    from metrics_book_runner.sync_monitoring import (
        OBSERVATION_INTERVAL_SECONDS,
        report_action_lane,
    )

    reported: float | None = None
    with (
        stoppable(),
        # The login that takes a send also waits for one, so this lane holds no other.
        psycopg.connect(
            os.environ["SYNC_GRANT_DATABASE_URL"],
            application_name="metrics_book_action_worker",
            autocommit=True,
            connect_timeout=2,
            options="-c statement_timeout=1500ms -c lock_timeout=500ms",
        ) as connection,
    ):
        connection.execute("listen action_send")
        report_connection_origins(project.root)
        while True:
            if take_action_lock(connection):
                try:
                    if lane_processes("actions"):
                        park_lane("actions")
                    run_action(project)
                finally:
                    connection.execute("select pg_advisory_unlock_all()")
                now = time.monotonic()
                if reported is None or now - reported >= OBSERVATION_INTERVAL_SECONDS:
                    report_action_lane(os.environ, stopped=False)
                    reported = now
            for _notification in connection.notifies(timeout=2, stop_after=1):
                break


def work(project: "Project", state_uri: str, database_url: str, git_sha: str) -> None:
    import time
    from datetime import UTC, datetime

    import psycopg

    from metrics_book.definition_digest import definition_digest
    from metrics_book_runner import records
    from metrics_book_runner.cli import park_lane, stoppable
    from metrics_book_runner.descendants import lane_processes
    from metrics_book_runner.lock import take_sync_lock
    from metrics_book_runner.sync_monitoring import (
        observe_private_state,
        observe_syncs,
        read_facts,
        report_sync_health,
    )

    notifications = any(
        project.stack.notifications.get(channel) is True
        for channel in ("email", "slack")
    )
    if not project.syncs and not notifications:
        return
    publish_syncs = tuple(
        definition
        for definition in project.syncs
        if definition.trigger == "after_publish"
    )
    digest = definition_digest(project.root)
    observed = 0.0
    with (
        stoppable(),
        psycopg.connect(
            database_url,
            application_name="metrics_book_sync_worker",
            autocommit=True,
            connect_timeout=2,
            options="-c statement_timeout=1500ms -c lock_timeout=500ms",
        ) as connection,
    ):
        connection.execute("listen notification_delivery")
        while True:
            if take_sync_lock(connection):
                try:
                    if lane_processes("sync"):
                        park_lane("sync")
                    # Fail only this lane's abandoned runs before inspecting dlt.
                    records.begin_run(
                        connection,
                        "00000000-0000-0000-0000-000000000000",
                        sync_only=True,
                    )
                    request = records.take_request(connection, git_sha, sync_only=True)
                    if request is not None:
                        records.begin_run(connection, request.run_id, sync_only=True)
                        run_request(connection, project, request, git_sha, state_uri)
                    # Outbound children share the protected lane until cleanup.
                    if notifications:
                        run_notification(project, state_uri)
                finally:
                    connection.execute("select pg_advisory_unlock_all()")
                if request is None:
                    for definition in publish_syncs:
                        if not take_sync_lock(connection):
                            continue
                        try:
                            facts, _ = read_facts(connection, definition.name)
                            state = observe_private_state(
                                state_uri, definition.name, facts
                            )
                            if not state.pending:
                                enqueue_publish(connection, definition, digest, git_sha)
                        finally:
                            connection.execute("select pg_advisory_unlock_all()")
                if project.syncs and time.monotonic() - observed >= 60:
                    now = datetime.now(UTC)
                    report_sync_health(
                        observe_syncs(
                            connection,
                            project.syncs,
                            state_uri=state_uri,
                            definition_digest=digest,
                            git_sha=git_sha,
                            now=now,
                            dispatcher_observed_at=now,
                        ),
                        os.environ,
                        now,
                    )
                    observed = time.monotonic()
            for _notification in connection.notifies(timeout=2, stop_after=1):
                break
