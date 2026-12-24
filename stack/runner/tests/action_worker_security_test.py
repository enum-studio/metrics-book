"""The lane that sends actions, beside the one that syncs: neither waits for the other,
neither is handed the other's work, and a stopped one says so by itself."""

import json
import os
import signal
import subprocess
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from itertools import pairwise
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import psycopg
import pytest
from action_lane_security_test import (
    dial,
    enqueue,
    https,
    operation_project,
    pause,
    transport,
)
from runner_support import local_operator_endpoint, wait_until
from sync_sender_security_test import TOKEN, Receiver
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import Database
from uid_boundary_security_test import uid_image

from metrics_book.project.connection_operations import load_connection_operation
from metrics_book_runner import (
    cli,
    context,
    descendants,
    identity,
    sync_monitoring,
    sync_startup,
    sync_worker,
)
from metrics_book_runner.action_lane import deliver_pending
from metrics_book_runner.lock import take_action_lock, take_sync_lock
from metrics_book_runner.records import Connection
from metrics_book_runner.sync_preview import SyncRefusedError

__all__ = ["dial", "https", "jobs_network", "transport", "uid_image"]

STATE = "file:///data/sync"


class SentError(Exception):
    pass


def test_a_send_starts_while_the_sync_lane_is_busy(
    database: Database, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    project: Any = SimpleNamespace(root=tmp_path)
    monkeypatch.setenv("SYNC_GRANT_DATABASE_URL", database.url("jobs_rw"))
    monkeypatch.delenv("VICTORIAMETRICS_URL", raising=False)
    # Which processes run is the kernel's to say, and is asked in the image below.
    monkeypatch.setattr(descendants, "lane_processes", lambda _: set())
    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as syncing,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as second,
    ):
        assert take_sync_lock(syncing)

        def send(_project: object) -> bool:
            # The sync goes on, and no second worker sends beside this one.
            assert not take_sync_lock(second)
            assert not take_action_lock(second)
            raise SentError

        monkeypatch.setattr(sync_worker, "run_action", send)
        with pytest.raises(SentError):
            sync_worker.work_actions(project)
        assert take_action_lock(second)


def test_a_second_worker_sends_nothing(
    database: Database, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The first may be waiting for a child, whose send the second would end."""
    project: Any = SimpleNamespace(root=tmp_path)
    monkeypatch.setenv("SYNC_GRANT_DATABASE_URL", database.url("jobs_rw"))
    monkeypatch.setattr(descendants, "lane_processes", lambda _: set())
    reached: list[str] = []
    monkeypatch.setattr(sync_worker, "run_action", lambda _: reached.append("send"))
    monkeypatch.setattr(
        sync_monitoring,
        "report_action_lane",
        lambda *_, **__: reached.append("healthy"),
    )

    def waited(*_: object, **__: object) -> Iterator[object]:
        raise SentError

    monkeypatch.setattr(psycopg.Connection, "notifies", waited)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as first:
        assert take_action_lock(first)
        with pytest.raises(SentError):
            sync_worker.work_actions(project)
    assert reached == []


@contextmanager
def sender_login(database: Database) -> Iterator[tuple[str, Connection]]:
    """The sender's own login, as an operator enables it, and the operator."""
    with (
        local_operator_endpoint(database) as port,
        psycopg.connect(database.url("postgres"), port=port, autocommit=True) as admin,
    ):
        admin.execute(
            "alter role sync_grant_consumer login password 'synthetic_consumer'"
        )
        try:
            yield (
                database.url("jobs_rw").replace(
                    "jobs_rw:jobs_rw_test", "sync_grant_consumer:synthetic_consumer"
                ),
                admin,
            )
        finally:
            admin.execute("alter role sync_grant_consumer nologin password null")


def sender_in_process(monkeypatch: pytest.MonkeyPatch, root: Path, login: str) -> None:
    """The worker's child without its process: which user it is needs the image."""

    class Child:
        returncode = 0

        def communicate(self, given: bytes, timeout: float) -> None:
            with psycopg.connect(login, autocommit=True) as connection:
                deliver_pending(
                    connection,
                    root,
                    json.loads(given)["send_id"],
                    {"CONNECTION__CRM__TOKEN": TOKEN},
                )

    monkeypatch.setenv("SYNC_GRANT_DATABASE_URL", login)
    monkeypatch.delenv("VICTORIAMETRICS_URL", raising=False)
    monkeypatch.setattr(context, "action_environment", lambda *_: {})
    monkeypatch.setattr(identity, "start_sync", lambda **_: Child())
    monkeypatch.setattr(descendants, "lane_processes", lambda _: set())
    monkeypatch.setattr(
        descendants,
        "stop_other_processes",
        lambda **_: SimpleNamespace(quiescent=True),
    )


def waits_with(monkeypatch: pytest.MonkeyPatch, meanwhile: Callable[[], None]) -> None:
    """What happens each time the worker has nothing left to do."""

    def waited(*_: object, **__: object) -> Iterator[object]:
        meanwhile()
        return iter(())

    monkeypatch.setattr(psycopg.Connection, "notifies", waited)


def stop_the_worker() -> None:
    raise SentError


@pytest.mark.parametrize(
    "stopped_by,ended",
    [
        (None, ("done", None)),
        ("pause", ("failed", "paused")),
        ("withdrawn", ("failed", "connection_changed")),
    ],
)
def test_the_worker_sends_nothing_that_was_stopped(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    transport: Receiver,
    stopped_by: str | None,
    ended: tuple[str, str | None],
) -> None:
    """A paused connection, and an action whose deployed file is gone. Without either
    the same worker sends it, so nothing else holds it here."""
    root = operation_project(tmp_path / "project", "PUT")
    operation = load_connection_operation(root, "crm", "create_task")
    with (
        sender_login(database) as (login, _),
        psycopg.connect(database.url("migrator"), autocommit=True) as queue,
    ):
        sender_in_process(monkeypatch, root, login)
        waits_with(monkeypatch, stop_the_worker)
        send_id = enqueue(queue, operation.digest)
        if stopped_by == "pause":
            pause(queue, "crm")
        elif stopped_by == "withdrawn":
            (root / "actions/create_task.yml").unlink()
        project: Any = SimpleNamespace(root=root)
        try:
            with pytest.raises(SentError):
                sync_worker.work_actions(project)
        finally:
            queue.execute("delete from paused")
        assert len(transport.requests) == (stopped_by is None)
        assert (
            queue.execute(
                "select status,reason from action_send where id=%s", (send_id,)
            ).fetchone()
            == ended
        )


def test_a_worker_whose_login_is_stopped_ends_and_sends_nothing(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    transport: Receiver,
) -> None:
    """NOLOGIN ends no open session, so the worker must not send over its own."""
    root = operation_project(tmp_path / "project", "PUT")
    operation = load_connection_operation(root, "crm", "create_task")
    queued: list[str] = []
    with (
        sender_login(database) as (login, admin),
        psycopg.connect(database.url("migrator"), autocommit=True) as queue,
    ):

        def stop_the_login() -> None:
            assert not queued, "the worker went on without its login"
            admin.execute("alter role sync_grant_consumer nologin")
            queued.append(enqueue(queue, operation.digest))

        sender_in_process(monkeypatch, root, login)
        waits_with(monkeypatch, stop_the_login)
        project: Any = SimpleNamespace(root=root)
        with pytest.raises(psycopg.OperationalError):
            sync_worker.work_actions(project)
        assert transport.requests == []
        assert queue.execute(
            "select id::text,status from action_send where id=%s", (queued[0],)
        ).fetchone() == (queued[0], "pending")


def test_no_action_worker_starts_once_delivery_is_no_longer_enabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MB_SYNC_ENABLED", raising=False)
    monkeypatch.delenv("MB_DEV_STACK", raising=False)
    monkeypatch.setattr(sync_startup, "has_connection_actions", lambda _: True)
    monkeypatch.setattr(sync_startup, "lane_environment", lambda *_: {})
    monkeypatch.setattr(sync_startup, "is_worker", lambda: True)
    project: Any = SimpleNamespace(
        root=Path("/"), syncs=(), stack=SimpleNamespace(notifications={})
    )
    with pytest.raises(SyncRefusedError) as refused:
        sync_startup.delivery_commands(project)
    assert refused.value.code == "sync.state_insecure"


def test_a_long_send_says_each_minute_that_the_lane_works(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """After a restart the last word is that the lane stopped, and a handler may take
    an hour. A send that is over within the minute says nothing here."""
    said: list[bool] = []
    monkeypatch.setattr(
        sync_monitoring,
        "report_action_lane",
        lambda _, *, stopped: said.append(stopped),
    )

    class Child:
        def __init__(self, seconds: float) -> None:
            self.left = seconds
            self.given: list[bytes | None] = []

        def communicate(self, given: bytes | None, timeout: float) -> None:
            self.given.append(given)
            self.left -= timeout
            if self.left > 0:
                raise subprocess.TimeoutExpired("sender", timeout)

    quick: Any = Child(10)
    sync_worker.wait_for_sender(quick, b"send", 15)
    assert said == []
    long: Any = Child(150)
    sync_worker.wait_for_sender(long, b"send", 615)
    # The request is written once.
    assert long.given == [b"send", None, None]
    wait_until(lambda: said == [False, False])


def test_a_lane_that_stays_stopped_is_said_again_each_minute(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    said: list[tuple[str, float]] = []
    now = 0.0

    def refuse(*_: object, **__: object) -> object:
        raise ValueError("synthetic")

    def advance_clock() -> float:
        nonlocal now
        now += 5.0
        if now >= 300:
            os.kill(os.getpid(), signal.SIGTERM)
        return now

    handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        with monkeypatch.context() as patched:
            patched.setattr(os, "environ", {})
            patched.setattr(cli, "start_with_credentials", refuse)
            patched.setattr(cli, "alert_lane", lambda lane: said.append((lane, now)))
            patched.setattr(cli.time, "monotonic", advance_clock)
            assert cli.supervise([["mbr", "action-worker"]]) == 143
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
    assert {lane for lane, _ in said} == {"actions"}
    at = [each for _, each in said]
    assert at[0] == 0 and len(at) >= 4
    gaps = [later - earlier for earlier, later in pairwise(at)]
    assert all(60 <= gap <= 80 for gap in gaps), at


def test_the_sync_lane_has_no_work_in_a_project_with_actions_alone() -> None:
    project: Any = SimpleNamespace(
        root=Path("/"), syncs=(), stack=SimpleNamespace(notifications={})
    )
    # It ends before it dials: this address answers nobody.
    sync_worker.work(project, STATE, "postgresql://127.0.0.1:1/none", "a" * 40)


@pytest.mark.parametrize(
    "actions,email,started",
    [
        (True, False, ["action-worker"]),
        (False, True, ["sync-worker"]),
        (True, True, ["sync-worker", "action-worker"]),
        (False, False, []),
    ],
)
def test_each_lane_starts_only_where_it_has_work(
    monkeypatch: pytest.MonkeyPatch, actions: bool, email: bool, started: list[str]
) -> None:
    class Role:
        def __enter__(self) -> "Role":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def execute(self, *_: object) -> Any:
            return SimpleNamespace(fetchone=lambda: (True,))

    for name in (
        "VICTORIAMETRICS_URL",
        "VICTORIAMETRICS_PASSWORD",
        "GATUS_URL",
        "GATUS_TOKEN",
        "SYNC_GRANT_DATABASE_URL",
        "PUBLIC_BASE_URL",
        "NOTIFY__EMAIL__API_KEY",
    ):
        monkeypatch.setenv(name, "synthetic")
    monkeypatch.setenv("SYNC_STATE_URI", STATE)
    monkeypatch.setenv("MB_SYNC_ENABLED", "1")
    monkeypatch.setenv("SYNC_DEFINITION_DIGEST", "digest")
    monkeypatch.delenv("MB_DEV_STACK", raising=False)
    monkeypatch.setattr(sync_startup, "definition_digest", lambda _: "digest")
    monkeypatch.setattr(sync_startup, "has_connection_actions", lambda _: actions)
    monkeypatch.setattr(sync_startup, "connection_names", lambda _: ())
    monkeypatch.setattr(sync_startup, "action_apps", lambda _: ())
    monkeypatch.setattr(sync_startup, "lane_environment", lambda *_: {})
    monkeypatch.setattr(sync_startup, "is_worker", lambda: True)
    monkeypatch.setattr(psycopg, "connect", lambda *_, **__: Role())
    project: Any = SimpleNamespace(
        root=Path("/"),
        syncs=(),
        stack=SimpleNamespace(notifications={"email": True} if email else {}),
    )
    commands = sync_startup.delivery_commands(project)
    assert [each[1] for each in commands] == started
    # The private dlt state is named to the sync lane alone.
    assert [STATE in each for each in commands] == [
        each == "sync-worker" for each in started
    ]


def test_a_stopped_action_lane_is_said_under_a_name_of_its_own(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent: list[str] = []
    monkeypatch.setenv("VICTORIAMETRICS_URL", "http://victoriametrics")
    monkeypatch.setenv("GATUS_URL", "http://gatus")
    monkeypatch.setenv("GATUS_TOKEN", "synthetic")
    monkeypatch.setattr(
        sync_monitoring, "send", lambda *_, content, **__: sent.append(content)
    )
    cli.alert_lane("actions")
    assert sent == ['metrics_book_action_lane_stopped{job="actions"} 1\n']
    now = datetime.now(UTC)
    healthy = sync_monitoring.SyncHealth(now, now, True)
    assert "action" not in sync_monitoring.health_metrics(healthy, now)
    sent.clear()
    cli.alert_lane("sync")
    assert sent and not any("action" in each for each in sent)


SEND_BESIDE_A_SYNC = """
import os, subprocess, sys, time
from pathlib import Path
from metrics_book_runner.descendants import lane_processes
from metrics_book_runner.identity import start_sync
from metrics_book_runner.lane_environment import lane_environment

syncing = start_sync(state_uri='file:///private/state', environment={})
assert syncing.stdout.readline() == b'ready\\n'
assert lane_processes('sync') == {syncing.pid}
environment = lane_environment('actions', context.project, {**os.environ, **GIVEN})
assert 'DATABASE_URL' not in environment
sender = subprocess.Popen(['mbr', 'action-worker'], env=environment)
until = time.monotonic() + 240
while not Path('/control/ended').exists():
    assert sender.poll() is None and time.monotonic() < until
    time.sleep(.05)
# Two sends came and went, with their cleanup, and the sync never noticed.
assert syncing.poll() is None and lane_processes('sync') == {syncing.pid}
sender.terminate()
sender.wait(timeout=10)
assert syncing.poll() is None
Path('/control/sync_lived').touch()
syncing.kill()
syncing.wait(timeout=5)
"""


def test_a_send_ends_while_a_sync_child_still_runs(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    """The whole lane in the jobs image: its worker, its login, its child. The network
    has no way out, so a send ends as one that could not reach its destination. The
    second one leaves only where nothing of the first is left: the worker parks else."""
    declared = operation_project(tmp_path / "declared")
    operation = load_connection_operation(declared, "crm", "create_task")
    files = {
        str(path.relative_to(declared)): path.read_text()
        for folder in ("connections", "actions")
        for path in (declared / folder).rglob("*.yml")
    }
    syncing = tmp_path / "sync.py"
    syncing.write_text("import time\nprint('ready', flush=True)\ntime.sleep(300)\n")
    with (
        sender_login(database) as (login, _),
        psycopg.connect(database.url("migrator"), autocommit=True) as queue,
    ):
        given = {
            "SYNC_GRANT_DATABASE_URL": login.replace(
                f"127.0.0.1:{database.port}", "database:5432"
            ),
            "CONNECTION__CRM__TOKEN": "synthetic_action_token",
        }
        sends = [enqueue(queue, operation.digest)]

        def ended() -> bool:
            row = queue.execute(
                "select status from action_send where id=%s", (sends[-1],)
            ).fetchone()
            return row == ("failed",)

        with running_job(
            database,
            tmp_path,
            uid_image,
            body=SEND_BESIDE_A_SYNC.replace("GIVEN", repr(given)),
            scripts=files,
            extra_secrets=given,
            pids_limit=512,
            use_init=True,
            security_options=(
                "--tmpfs=/private:mode=0755",
                "--tmpfs=/private/state:uid=1003,gid=1003,mode=0700",
                f"--volume={syncing}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/sync.py:ro",
            ),
        ) as (name, _):
            wait_until(ended, timeout_seconds=60)
            sends.append(enqueue(queue, operation.digest))
            wait_until(ended, timeout_seconds=60)
            (tmp_path / "control/ended").touch()
            wait_until((tmp_path / "control/sync_lived").exists, timeout_seconds=30)
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, text=True, check=True
            )
        reasons = queue.execute(
            "select reason from action_send where id=any(%s::uuid[])", (sends,)
        ).fetchall()
        # The child itself said why. A child that broke would say sender_failed.
        assert reasons == [("destination_unavailable",)] * 2, logs.stdout + logs.stderr
        assert "synthetic_action_token" not in logs.stdout + logs.stderr
