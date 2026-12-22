"""Real dlt packages, Postgres/Cerbos grants and replay-safe HTTPS effects."""

import asyncio
import gzip
import hashlib
import json
import os
import queue
import shutil
import signal
import ssl
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from uuid import uuid4

import dlt
import duckdb
import psycopg
import pytest
from psycopg.sql import SQL, Identifier
from psycopg.types.json import Jsonb
from runner_support import REPOSITORY, local_operator_endpoint
from testkit.postgres import Database
from warehouses.lake_support import built_lake
from warehouses.warehouses_support import empty_warehouse, warehouse_url

from metrics_book.dev.test_resources import CHECKOUT as CHECKOUT_LABEL
from metrics_book.dev.test_resources import resource_labels
from metrics_book.project.sync_adapters import AdapterDescriptor
from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner import records, sync_destination, sync_sender
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.sync_control import Operation, RunFact, SyncControl
from metrics_book_runner.sync_destination import DeliveryResult, _Session
from metrics_book_runner.sync_preview import (
    MAX_DEPLOYMENT_STORAGE_BYTES,
    SyncRefusedError,
)
from metrics_book_runner.warehouses import WarehouseError, ddl
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.export import PublishedInput
from metrics_book_runner.warehouses.postgres import PostgresWarehouse, run_schema

DESCRIPTOR = AdapterDescriptor(
    "fixture",
    "a" * 40,
    "PUT",
    "/records/{key}",
    "Authorization",
    tuple(AdapterDescriptor.encodings.items()),
    "idempotent",
    "all_rows_or_raise",
)

SERVICE = r"""
import { writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { setImmediate as tick } from 'node:timers/promises';
import { createSyncService } from ROOT/apps/api/src/services/sync.ts';
import { createSyncRequests } from ROOT/apps/api/src/services/sync-requests.ts';
import { parseSyncCatalog } from ROOT/apps/api/src/services/sync-project.ts';
import { createAuditLog } from ROOT/apps/api/src/audit/audit-log.ts';
import { createOpsAction } from ROOT/apps/api/src/services/ops-action.ts';
import { createRateLimiter } from ROOT/apps/api/src/services/rate-limit.ts';
import { createAuthorizer } from ROOT/apps/api/src/access/authorize.ts';
import { deadlinedPool } from ROOT/apps/api/src/services/deadlined-pool.ts';
import { startCerbosPolicy } from ROOT/apps/api/test/cerbos-policy.ts';
const require = createRequire(ROOT/apps/api/package.json');
const pg = require('pg');
// Protocol lines go to a pipe of their own, so nothing the service logs on
// stdout or stderr can be read as one.
const protocol = Number(process.env.MB_SYNC_PROTOCOL_FD);
const say = line => writeSync(protocol, line + '\n');
const input = createInterface({input:process.stdin});
const lines = input[Symbol.asyncIterator]();
// Cerbos holds no state between decisions and these rules never change, so
// one policy server decides every session this process serves.
const policy = startCerbosPolicy({'sync.yaml': `
    - actions: [send]
      effect: EFFECT_ALLOW
      roles: [exporter]
    - actions: [preview]
      effect: EFFECT_ALLOW
      roles: [admin]
`});
// What keeps the event loop alive, counted by kind once pending callbacks ran.
async function active() {
  for (let i = 0; i < 5; i++) await tick();
  const counts = new Map();
  for (const kind of process.getActiveResourcesInfo())
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return counts;
}
// What a stopped session left keeping the loop alive. A process per session
// proved this by exiting; here the session must leave no more than it found.
async function leftover(baseline) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const left = [...await active()]
      .filter(([kind, count]) => count > (baseline.get(kind) ?? 0))
      .map(([kind, count]) => kind + ' x' + (count - (baseline.get(kind) ?? 0)));
    if (left.length === 0 || Date.now() > deadline) return left;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
// One session per harness: a sync service built from nothing but its line,
// started, and stopped with its pools before the next line is read.
async function session(c) {
  const pool = deadlinedPool(c.url, 500, 750);
  pool.options.max = 1; pool.maxWaiting = 0;
  const dependencies = {pool,
    listener:()=>new pg.Client({connectionString:c.url}),
    authorizer:createAuthorizer(policy.url),
    access:{assignments:[],serviceAccounts:new Map(
      ['orders','customers'].map(name=>['sync_'+name,{
        name:'sync_'+name,owner:'data@example.com',roles:['exporter','sales_viewer'],
        attributes:{},credential_kinds:[],max_key_age_days:90}]))},
    datasets:{names:()=>['orders'],attributes:async()=>({tags:['domain:sales'],template:null,
      domain:'sales',restricted:false,declared:true})},
    // Parsed as the api parses its baked catalog, so a fixture that drifts
    // from the catalog format stops here instead of refusing every admission.
    catalog:parseSyncCatalog({git_sha:c.sha,definition_digest:c.digest,
      syncs:[c.entry,{...c.entry,name:'customers',principal:'sync_customers'}]}),
    deployment:{repository:'example/repository',branch:'main',git_sha:c.sha,definition_digest:c.digest,ownership_digest:c.digest},
    revalidate:async caller=>({id:caller.principal_id,kind:'person',roles:['admin'],
      attributes:{},via:caller.via,client_id:null})};
  const service = createSyncService(dependencies);
  const auditPool = c.joined ? new pg.Pool({connectionString:c.audit_url}) : null;
  const requestsPool = c.joined ? deadlinedPool(c.url) : null;
  try {
    await service.start(); say('ready ' + c.session);
    if (!c.joined) await lines.next();
    else {
      const audit = createAuditLog(auditPool, requestsPool);
      const requests = createSyncRequests({...dependencies,pool:requestsPool,audit,
        act:createOpsAction({authorizer:dependencies.authorizer,audit,
          limiter:createRateLimiter(requestsPool)})});
      for (let next = await lines.next(); !next.done; next = await lines.next()) {
        const line = next.value;
        if (line === 'close') break;
        const command = JSON.parse(line);
        let result;
        try {
          result = await requests.enqueue({requestId:command.request_id,
            principal:{id:'synthetic_caller',kind:'person',roles:command.roles,
              attributes:{},via:'browser',client_id:null,
              connection:{kind:'session',id:'synthetic_session'}}},
            c.entry.name,{source_run_id:command.source},false,null);
        } catch (error) {
          result = {code:error.code,status:error.status};
        }
        say('reply ' + c.session + ' ' + JSON.stringify(result));
      }
    }
  } finally {
    await service.stop(); await pool.end();
    await auditPool?.end(); await requestsPool?.end();
  }
}
try {
  say('host ' + policy.url.port);
  for (let next = await lines.next(); !next.done; next = await lines.next()) {
    const c = JSON.parse(next.value);
    const baseline = await active();
    try {
      await session(c);
      const left = await leftover(baseline);
      if (left.length === 0) say('closed ' + c.session);
      else say('failed ' + c.session + ' ' +
        JSON.stringify('left running after stop: ' + left.join(', ')));
    } catch (error) {
      say('failed ' + c.session + ' ' + JSON.stringify(String(error?.stack ?? error)));
    }
  }
} finally {
  policy.close(); input.close();
}
"""


class SyncServiceHost:
    """One sync-service process per worker, so Node, the TypeScript loader and
    the policy Cerbos start once. Each harness opens one numbered session on
    it: a fresh sync service and pools, stopped before the harness is torn
    down. Every protocol line names its session, so a stale or stray line
    fails the case that reads it and the next case gets a fresh host."""

    def __init__(self, script: Path) -> None:
        self.script = script
        self.process: subprocess.Popen[str] | None = None
        self.replies: queue.Queue[str] = queue.Queue()
        self.errors: list[str] = []
        self.drain: threading.Thread | None = None
        self.cerbos: str | None = None
        self.number = 0

    def _start(self) -> subprocess.Popen[str]:
        node = shutil.which("node")
        assert node is not None
        assert subprocess.check_output([node, "--version"], text=True).startswith(
            "v24."
        )
        read, write = os.pipe()
        try:
            process = subprocess.Popen(
                # tsx's loader in this process, not its CLI: the CLI runs the
                # script in a child that inherits no protocol pipe, and a kill
                # would reach only the parent.
                [
                    node,
                    "--import",
                    (REPOSITORY / "apps/api/node_modules/tsx/dist/loader.mjs").as_uri(),
                    str(self.script),
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                pass_fds=(write,),
                env={**os.environ, "MB_SYNC_PROTOCOL_FD": str(write)},
                text=True,
            )
        except BaseException:
            os.close(read)
            raise
        finally:
            os.close(write)
        output = process.stdout
        assert output is not None
        errors: list[str] = []
        replies: queue.Queue[str] = queue.Queue()

        def relay() -> None:
            with open(read, encoding="utf-8") as protocol:
                for line in protocol:
                    replies.put(line)
            replies.put("")

        threading.Thread(target=relay, daemon=True).start()
        self.drain = threading.Thread(target=lambda: errors.extend(output), daemon=True)
        self.drain.start()
        self.process, self.replies, self.errors = process, replies, errors
        self.cerbos = None
        started = self._reply(120)
        if not started.startswith("host "):
            self._abandon()
            raise AssertionError(
                "sync service host did not start: " + started + self.stderr(0)
            )
        self.cerbos = self._policy_container(started.split()[1])
        return process

    def _policy_container(self, port: str) -> str:
        # The policy Cerbos is found by the testkit labels it carries, so only
        # an object this checkout's tests made is ever removed.
        labels = resource_labels() or {CHECKOUT_LABEL: str(REPOSITORY.resolve())}
        listed = subprocess.run(
            [
                "docker",
                "ps",
                *(f"--filter=label={key}={value}" for key, value in labels.items()),
                "--filter=name=_policy_",
                "--format={{.Names}} {{.Ports}}",
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
        ).stdout.splitlines()
        names = [
            line.split()[0] for line in listed if f"127.0.0.1:{port}->3592/tcp" in line
        ]
        assert len(names) == 1, listed
        return names[0]

    def _reply(self, timeout: float) -> str:
        try:
            return self.replies.get(timeout=timeout)
        except queue.Empty:
            return f"no reply within {timeout:g} seconds\n"

    def _abandon(self) -> None:
        """Kill the host and its policy Cerbos, so the next case starts both
        fresh. A kill is reported by the case that calls this."""
        process, self.process = self.process, None
        if process is not None:
            process.kill()
            process.wait()
            if self.drain is not None:
                # What the killed host wrote is read to its end first.
                self.drain.join(timeout=10)
        if self.cerbos is not None:
            subprocess.run(
                ["docker", "rm", "--force", "--volumes", self.cerbos],
                capture_output=True,
                check=False,
                timeout=60,
            )
            self.cerbos = None

    @contextmanager
    def session(self, config: dict[str, object]) -> Iterator["SyncServiceHost"]:
        process = self.process
        if process is not None and process.poll() is not None:
            # A host leaves only when its stdin closes; between sessions an
            # exit is a crash, reported here with what it wrote.
            code, logged = process.returncode, self.stderr(0)
            self._abandon()
            raise AssertionError(
                f"sync service host exited with {code} between sessions: {logged}"
            )
        if process is None:
            process = self._start()
        assert process.stdin is not None
        self.number += 1
        number = self.number
        logged = len(self.errors)
        process.stdin.write(json.dumps({**config, "session": number}) + "\n")
        process.stdin.flush()
        ready = self._reply(120)
        if ready != f"ready {number}\n":
            self._abandon()
            raise AssertionError(
                f"sync service session {number} did not start: "
                + ready
                + self.stderr(logged)
            )
        try:
            yield self
        finally:
            if process.poll() is None:
                process.stdin.write("close\n")
                process.stdin.flush()
            reply = self._reply(300)
            if reply != f"closed {number}\n":
                self._abandon()
                pytest.fail(
                    f"sync service session {number} did not stop cleanly: "
                    + reply
                    + self.stderr(logged)
                )

    def request(self, command: dict[str, object]) -> dict:
        """One sync request in the current joined session, and its reply."""
        process = self.process
        assert process is not None and process.stdin is not None
        process.stdin.write(json.dumps(command) + "\n")
        process.stdin.flush()
        reply = self._reply(300)
        prefix = f"reply {self.number} "
        if not reply.startswith(prefix):
            self._abandon()
            raise AssertionError(
                f"sync service session {self.number} sent no reply: " + reply
            )
        return json.loads(reply[len(prefix) :])

    def stderr(self, since: int) -> str:
        process, drain = self.process, self.drain
        if process is not None and drain is not None and process.poll() is not None:
            # What an exited process wrote is read to its end first.
            drain.join(timeout=10)
        return "".join(self.errors[since:])

    def close(self) -> None:
        process = self.process
        if process is None:
            return
        assert process.stdin is not None
        if process.poll() is None:
            process.stdin.close()
        try:
            process.wait(timeout=300)
        except subprocess.TimeoutExpired:
            self._abandon()
            pytest.fail("sync service did not stop after its last session")
        assert process.returncode == 0, self.stderr(0)


@pytest.fixture(scope="session")
def sync_service(
    tmp_path_factory: pytest.TempPathFactory,
) -> Iterator[SyncServiceHost]:
    script = tmp_path_factory.mktemp("sync-service") / "sync-service.mts"
    script.write_text(SERVICE.replace("ROOT", "'" + str(REPOSITORY)))
    host = SyncServiceHost(script)
    try:
        yield host
    finally:
        host.close()


class Upserts(ThreadingHTTPServer):
    daemon_threads = True
    mode = "ok"
    side_effects = 0
    hook: Any = None

    def __init__(self, address: str = "127.0.0.1") -> None:
        super().__init__((address, 0), UpsertHandler)
        self.requests: list[bytes] = []
        self.deliveries: list[dict[str, Any]] = []
        self.effects: dict[str, bytes] = {}
        self.accepted = threading.Event()
        self.release = threading.Event()


class UpsertHandler(BaseHTTPRequestHandler):
    server: Upserts

    def log_message(self, format: str, *args: object) -> None:
        return

    def do_PUT(self) -> None:
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.requests.append(body)
        self.server.deliveries.append(
            {
                "path": self.path,
                "body": json.loads(body),
                "credential_ok": self.headers.get("Authorization")
                == "synthetic/destination+credential=",
            }
        )
        if self.server.mode == "refused" or (
            self.server.mode == "retry_then_refuse" and len(self.server.requests) > 1
        ):
            self.send_response(400)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.server.effects.get(self.path) != body:
            self.server.effects[self.path] = body
            self.server.side_effects += 1
        self.server.accepted.set()
        if self.server.hook is not None:
            self.server.hook()
        if self.server.mode == "crash":
            self.server.release.wait(15)
            return
        answer = json.dumps(
            {"acknowledged_rows": 0 if self.server.mode == "partial" else 1}
        ).encode()
        if self.server.mode == "oversized_response":
            answer = b"x" * 65537
        self.send_response(
            429
            if self.server.mode in {"accepted_429", "retry_then_refuse"}
            else 503
            if self.server.mode == "retry"
            else 200
        )
        if self.server.mode == "invalid_response":
            self.send_header("Content-Encoding", "br")
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        self.wfile.write(answer)


@contextmanager
def serving_upserts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, address: str
) -> Iterator[tuple[Upserts, Path]]:
    private, certificate = tmp_path / "private.pem", tmp_path / "certificate.pem"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=public.test",
            "-addext",
            "subjectAltName=DNS:public.test",
            "-keyout",
            str(private),
            "-out",
            str(certificate),
        ],
        check=True,
        capture_output=True,
    )
    server = Upserts(address)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, private)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    real_connect = asyncio.open_connection

    async def resolve(host: str) -> list[str]:
        return ["8.8.8.8"]

    async def connect(
        resolved: str, host: str
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        assert resolved == "8.8.8.8" and host == "public.test"
        return await real_connect(
            address,
            server.server_port,
            ssl=ssl.create_default_context(cafile=certificate),
            server_hostname=host,
        )

    monkeypatch.setattr(sync_sender, "ADAPTERS", (DESCRIPTOR,))
    monkeypatch.setattr(sync_destination, "ADAPTERS", (DESCRIPTOR,))
    monkeypatch.setattr(sync_sender, "_resolve", resolve)
    monkeypatch.setattr(sync_sender, "_connect", connect)
    try:
        yield server, certificate
    finally:
        server.release.set()
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.fixture
def upserts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[Upserts, Path]]:
    with serving_upserts(tmp_path, monkeypatch, "127.0.0.1") as value:
        yield value


@pytest.fixture
def container_upserts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, testkit_host_address: str
) -> Iterator[tuple[Upserts, Path]]:
    """Upserts a container started with testkit.host.ADD_HOST reaches at
    host.docker.internal."""
    with serving_upserts(tmp_path, monkeypatch, testkit_host_address) as value:
        yield value


class Harness:
    def __init__(
        self,
        database: Database,
        root: Path,
        warehouse: Any,
        source: PublishedInput,
        consumer: Any,
        writer: Any,
        jobs: Any,
        receiver: Upserts,
        name: str = "orders",
        queue: bool = True,
        min_interval_seconds: int = 3600,
    ) -> None:
        self.database, self.root, self.warehouse, self.source = (
            database,
            root,
            warehouse,
            source,
        )
        self.consumer, self.writer, self.jobs, self.receiver = (
            consumer,
            writer,
            jobs,
            receiver,
        )
        self.orders = Identifier(run_schema(source.run_id), "fct_orders")
        self.definition = SyncDefinition(
            name,
            "data@example.com",
            f"sync_{name}",
            source.model_id,
            {"order_id": "external_id", "amount": "value"}
            | (
                {"published_id": "generation"}
                if "published_id" in source.columns
                else {}
            ),
            ("order_id",),
            SyncDestination(
                "fixture", "https://public.test", ("DESTINATION__FIXTURE__TOKEN",)
            ),
            "manual",
            replace(
                SyncLimits(),
                max_rows=12,
                callback_rows=2,
                min_interval_seconds=min_interval_seconds,
            ),
        )
        if queue:
            self.invoke("run")

    def invoke(
        self, mode: str, failed: str | None = None, *, age_quota: bool = True
    ) -> None:
        if hasattr(self, "control"):
            # A fixture-created invocation replaced before admission never ran.
            with psycopg.connect(self.database.url("migrator")) as maintenance:
                maintenance.execute(
                    "update run set status='skipped',finished_at=now() where id=%s "
                    "and status='running' and not exists(select 1 from "
                    "sync_authorization_request pending join sync_grant granted "
                    "on granted.request_id=pending.id where "
                    "pending.invocation_run_id=%s and granted.consumed_at is not null)",
                    (self.control.invocation_run_id, self.control.invocation_run_id),
                )
        if mode == "resume" and age_quota:
            # Resume remains a charged manual attempt. This disposable fixture's
            # previous attempt is outside the real database's rolling window.
            with psycopg.connect(self.database.url("migrator")) as maintenance:
                maintenance.execute(
                    "update sync_quota set started_at=started_at-interval '1 day',"
                    "deadline=deadline-interval '1 day' where invocation_run_id=%s",
                    (failed,),
                )
        invocation = str(uuid4())
        self.jobs.execute(
            "insert into run(id,job,trigger,git_sha,status) "
            "values(%s,'sync','manual',%s,'running')",
            (invocation, self.source.git_sha),
        )
        with psycopg.connect(self.database.url("api_rw"), autocommit=True) as api:
            queued = api.execute(
                "select "
                "sync_enqueue_manual(%s,%s,%s,%s,%s,'person','synthetic_caller','cli',%s,null,'named',false)",
                (
                    self.definition.name,
                    "b" * 64,
                    self.source.run_id,
                    mode,
                    failed,
                    Jsonb({"kind": "session", "id": "synthetic_session"}),
                ),
            ).fetchone()
        assert queued is not None
        self.jobs.execute(
            "update job_request set run_id=%s where id=%s", (invocation, queued[0])
        )
        self.control = SyncControl(
            self.consumer,
            self.writer,
            self.definition,
            self.source,
            invocation,
            "b" * 64,
            self.source.columns,
        )
        self._sent_before = len(self.receiver.requests)

    def session(self) -> _Session:
        return _Session(
            self.root,
            self.control,
            "synthetic/destination+credential=",
            owner_uid=os.getuid(),
            owner_gid=os.getgid(),
        )

    def facts(self) -> tuple[RunFact, ...]:
        rows = self.jobs.execute(
            "select run.id::text,run.status,step.detail,queued.args,"
            "extract(epoch from run.started_at) from run join "
            "job_request queued on queued.run_id=run.id left join run_step step"
            " on step.run_id=run.id where queued.args->>'sync_name'=%s "
            "order by run.started_at",
            (self.definition.name,),
        ).fetchall()
        return tuple(
            RunFact(
                row[0],
                row[1],
                tuple((row[2] or {}).get("load_ids", [])),
                (row[2] or {}).get("code") == "sync.result_failed",
                row[3]["mode"],
                row[3].get("failed_run_id"),
                (row[2] or {}).get("attempted_requests"),
                float(row[4]),
                (row[2] or {}).get("outcome"),
            )
            for row in rows
        )

    def fail(
        self,
        code: str = "sync.delivery_ambiguous",
        *,
        attempted: int | None = None,
        outcome: str | None = None,
    ) -> str:
        run = self.control.invocation_run_id
        ids = self.session().status(self.facts()).load_ids
        self.jobs.execute(
            "insert into "
            "run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
            "values(%s,'delivery','sync_send',now(),0,'failed',%s)",
            (
                run,
                Jsonb(
                    {
                        "load_ids": ids,
                        "code": code,
                        "outcome": outcome,
                        "attempted_requests": attempted
                        if attempted is not None
                        else len(self.receiver.requests) - self._sent_before,
                    }
                ),
            ),
        )
        self.jobs.execute(
            "update run set status='failed',finished_at=now() where id=%s", (run,)
        )
        return run

    def results(self) -> list[str]:
        with psycopg.connect(self.database.url("migrator")) as connection:
            return [
                row[0]
                for row in connection.execute(
                    "select status from audit_event where action='sync_result' "
                    "order by id"
                ).fetchall()
            ]

    def passed(self, report: Any) -> None:
        invocation = self.control.invocation_run_id
        self.jobs.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
            "values(%s,'delivery','sync_send',now(),0,'passed',%s)",
            (
                invocation,
                Jsonb(
                    {
                        "load_ids": report.load_ids if report is not None else (),
                        "attempted_requests": report.attempted_requests
                        if report is not None
                        else 0,
                    }
                ),
            ),
        )
        self.jobs.execute(
            "update run set status='passed',finished_at=now() where id=%s",
            (invocation,),
        )


SCENARIO_KEYS = {
    "duplicate_key": ["o1", "o2", "o3", "o1"],
    "retirement": ["o" * i for i in range(1, 12)],
}


def _order_keys(row_count: int, scenario: str | None) -> list[str]:
    return SCENARIO_KEYS.get(scenario or "", [f"o{i}" for i in range(1, row_count + 1)])


def _create_orders(
    connection: psycopg.Connection,
    orders: Identifier,
    row_count: int,
    scenario: str | None,
) -> None:
    connection.execute(
        SQL(
            "create table {} as select order_id,1.2345::decimal(18,4) amount "
            "from unnest(%s::text[]) with ordinality as keys(order_id,position) "
            "order by position"
        ).format(orders),
        [_order_keys(row_count, scenario)],
    )


def _orders_query(row_count: int, scenario: str | None) -> str:
    """The orders mart as one query, keys inline, as a dbt model would build it."""
    keys = ", ".join(
        ddl.string_literal(key) for key in _order_keys(row_count, scenario)
    )
    return (
        "select order_id, 1.2345::decimal(18,4) amount "
        f"from unnest([{keys}]::text[]) with ordinality as keys(order_id, position) "
        "order by position"
    )


def _copy_orders(target: Path, row_count: int, scenario: str | None) -> None:
    with duckdb.connect() as native:
        native.sql(_orders_query(row_count, scenario)).write_parquet(str(target))


@pytest.mark.parametrize(
    "scenario,keys",
    [
        ("duplicate_key", ["o1", "o2", "o3", "o1"]),
        ("retirement", ["o" * i for i in range(1, 12)]),
    ],
)
@pytest.mark.parametrize("engine", ["duckdb", "postgres"])
@pytest.mark.parametrize("changed", [False, True])
def test_warehouse_scenario_keys(
    tmp_path: Path,
    scenario: str,
    keys: list[str],
    engine: str,
    changed: bool,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
) -> None:
    if changed:
        keys = [*keys, "shared_key"]
        monkeypatch.setitem(SCENARIO_KEYS, scenario, keys)
    target = tmp_path / "orders.parquet"
    with duckdb.connect() as native:
        if engine == "duckdb":
            _copy_orders(target, len(keys), scenario)
            rows = native.execute(
                "select order_id from read_parquet(?)", [str(target)]
            ).fetchall()
        else:
            database = request.getfixturevalue("database")
            with psycopg.connect(warehouse_url(database)) as connection:
                _create_orders(connection, Identifier("orders"), len(keys), scenario)
                rows = connection.execute("select order_id from orders").fetchall()
                connection.rollback()
    assert [row[0] for row in rows] == keys


@pytest.fixture(params=["duckdb", "postgres"])
def harness(
    request: pytest.FixtureRequest,
    database: Database,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    upserts: tuple[Upserts, Path],
    sync_service: SyncServiceHost,
) -> Iterator[Harness]:
    scenario = (
        request.param[2]
        if isinstance(request.param, tuple) and len(request.param) == 3
        else None
    )
    joined = scenario == "joined"
    replay = scenario == "replay"
    row_count = {"oversized": 13, "single_row": 1, "retirement": 11}.get(
        scenario or "", 4
    )
    engine = request.param[0] if isinstance(request.param, tuple) else request.param
    lease_seconds = request.param[1] if isinstance(request.param, tuple) else 90
    root = tmp_path / "state"
    root.mkdir(mode=0o700)
    previous = os.umask(0o077)
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    monkeypatch.setenv("DLT_DATA_DIR", str(root))
    run, sha, model = (
        str(uuid4()),
        "a" * 40,
        "model.project.fct_orders",
    )
    columns = {
        "order_id": {"name": "order_id", "data_type": "text"},
        "amount": {"name": "amount", "data_type": "decimal(18,4)"},
    }
    if replay:
        columns["published_id"] = {"name": "published_id", "data_type": "text"}
    nodes = {
        model: {
            "unique_id": model,
            "resource_type": "model",
            "package_name": "project",
            "alias": "fct_orders",
            "schema": "marts",
            "fqn": ["project", "marts", "fct_orders"],
            "config": {
                "materialized": "table",
                "contract": {"enforced": True},
            },
            "columns": columns,
        }
    }
    for kind in ("unique", "not_null"):
        nodes[kind] = {
            "unique_id": kind,
            "resource_type": "test",
            "depends_on": {"nodes": [model]},
            "test_metadata": {"name": kind, "kwargs": {"column_name": "order_id"}},
            "config": {"severity": "ERROR"},
        }
    manifest = {
        "metadata": {"project_name": "project", "invocation_id": "fixture"},
        "nodes": nodes,
    }
    bundle = json.dumps(
        {
            "run_id": run,
            "git_sha": sha,
            "status": "passed",
            "build_step_id": 1,
            "manifest": manifest,
            "run_results": {
                "metadata": manifest["metadata"],
                "results": [
                    {"unique_id": i, "status": "success" if i == model else "pass"}
                    for i in nodes
                ],
            },
        }
    ).encode()
    source = PublishedInput(run, sha, model, tuple(columns), ("order_id",), bundle)
    with (
        local_operator_endpoint(database) as port,
        psycopg.connect(database.url("postgres"), port=port, autocommit=True) as admin,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as build,
    ):
        assert take_build_lock(build, 0)
        build_run = records.start_run(build, job="chain", trigger="manual", git_sha=sha)
        assert not jobs.execute(
            "select exists(select from pg_locks where pid=pg_backend_pid() "
            "and locktype='advisory')"
        ).fetchone()[0]
        admin.execute(
            "alter role warehouse_export_reader login password 'synthetic_export'"
        )
        admin.execute(
            "alter role sync_grant_consumer login password 'synthetic_consumer'"
        )
        admin.execute("alter role sync_result_writer login password 'synthetic_writer'")
        url = warehouse_url(database)
        if engine == "duckdb":
            marts = tmp_path / "marts"
            marts.mkdir()
            warehouse = DuckdbWarehouse(
                build_path=tmp_path / "build" / "build.duckdb", marts=marts
            )
            orders_query = _orders_query(row_count, scenario)
            if replay:
                orders_query = (
                    "select 'o'||i::text order_id,1.2345::decimal(18,4) amount,"
                    f"{ddl.string_literal(run)}::text published_id "
                    "from range(1,5) t(i)"
                )
            built_lake(warehouse, {"fct_orders": orders_query})
        else:
            empty_warehouse(url)
            warehouse = PostgresWarehouse(url=url)
            schema = Identifier(run_schema(run))
            orders = Identifier(run_schema(run), "fct_orders")
            with psycopg.connect(url) as native:
                native.execute(SQL("create schema {}").format(schema))
                _create_orders(native, orders, row_count, scenario)
        if replay and engine == "postgres":
            with psycopg.connect(url) as native:
                native.execute(
                    SQL("alter table {} add column published_id text").format(orders)
                )
                native.execute(
                    SQL("update {} set published_id=%s").format(orders),
                    (run,),
                )
        monkeypatch.setenv(
            "WAREHOUSE_EXPORT_READER_DATABASE_URL",
            url.replace(
                "warehouse:warehouse_test", "warehouse_export_reader:synthetic_export"
            ),
        )
        warehouse.publish(run, export_models=(model,), manifest=manifest)
        warehouse.bind_run(build, build_run)
        jobs.execute(
            "insert into run(id,job,trigger,git_sha,status) "
            "values(%s,'chain','manual',%s,'passed')",
            (run, sha),
        )
        jobs.execute(
            "insert into "
            "run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
            "values(%s,'publish','publish',now(),0,'passed','{}'),(%s,'dbt "
            "build','dbt_build',now(),0,'passed',%s)",
            (run, run, Jsonb({"artifact_sha256": hashlib.sha256(bundle).hexdigest()})),
        )
        consumer_url = database.url("jobs_rw").replace(
            "jobs_rw:jobs_rw_test", "sync_grant_consumer:synthetic_consumer"
        )
        writer_url = database.url("jobs_rw").replace(
            "jobs_rw:jobs_rw_test", "sync_result_writer:synthetic_writer"
        )
        with (
            psycopg.connect(consumer_url, autocommit=True) as consumer,
            psycopg.connect(writer_url, autocommit=True) as writer,
        ):
            value = Harness(
                database,
                root,
                warehouse,
                source,
                consumer,
                writer,
                jobs,
                upserts[0],
                queue=not joined,
                min_interval_seconds=900 if replay else 3600,
            )
            digest = "b" * 64
            if joined:
                from sync_joined_security_test import prepare_joined

                digest = prepare_joined(value, engine)
            with psycopg.connect(database.url("api_rw"), autocommit=True) as api:
                api.execute(
                    "select sync_verify(true,'example/repository','main',%s,%s,%s,300)",
                    (sha, digest, digest),
                )
            entry = {
                "name": "orders",
                "principal": "sync_orders",
                "model": model,
                "trigger": "manual",
                "origin": "https://public.test",
                "columns": list(columns),
                "primary_key": ["order_id"],
                "fields": [
                    {
                        "dataset": "orders",
                        "column": c,
                        "field": "orders." + c,
                        "restricted": False,
                        "policy_tags": [],
                        "unfit": [],
                    }
                    for c in columns
                ],
                "unmask": [],
                "policy_tags": {},
                "lease_seconds": lease_seconds,
                **(
                    {
                        # amount carries pii, which the sync does not unmask.
                        "fields": [
                            {
                                "dataset": "orders",
                                "column": c,
                                "field": "orders." + c,
                                "restricted": False,
                                "policy_tags": ["pii"] if c == "amount" else [],
                                "unfit": [],
                            }
                            for c in columns
                        ],
                        "unmask": [],
                        "policy_tags": {"pii": {"mask": "sha256", "round_step": None}},
                    }
                    if scenario == "masked"
                    else {}
                ),
                "limits": {
                    "max_rows": 12,
                    "max_bytes": 262144,
                    "max_requests": 16,
                    "max_attempts_24h": 24,
                    "min_interval_seconds": (
                        value.definition.limits.min_interval_seconds
                    ),
                    "max_bytes_24h": 16777216,
                    "timeout_seconds": 300,
                },
            }
            with sync_service.session(
                {
                    "url": database.url("api_rw"),
                    "sha": sha,
                    "digest": digest,
                    "entry": entry,
                    "joined": joined,
                    "audit_url": database.url("audit_writer"),
                }
            ) as service:
                value.service = service
                yield value
        admin.execute("alter role warehouse_export_reader nologin password null")
        admin.execute("alter role sync_grant_consumer nologin password null")
        admin.execute("alter role sync_result_writer nologin password null")
    os.umask(previous)


@pytest.mark.parametrize(
    "mode,operation,available",
    [
        ("run", "read", True),
        ("resume", "read", True),
        ("preview", "preview", True),
        ("resume", "preview", False),
        ("discard", "read", False),
        ("discard", "preview", False),
        ("discard", "send", False),
        ("discard", "discard", True),
    ],
)
@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_recovery_caller_operation_contract(
    harness: Harness, mode: str, operation: str, available: bool
) -> None:
    failed = None
    if mode in {"resume", "discard"}:
        harness.receiver.mode = "partial"
        with pytest.raises(SyncRefusedError):
            harness.session().run(harness.warehouse, harness.facts())
        failed = harness.fail()
        harness.receiver.mode = "ok"
    harness.invoke(mode, failed)
    session = harness.session()
    before = len(harness.receiver.requests)

    def execute() -> object:
        if operation == "read":
            return (
                session.resume(harness.warehouse, failed, harness.facts())
                if failed
                else session.run(harness.warehouse, harness.facts())
            )
        if operation == "preview":
            return session.preview(harness.warehouse, harness.facts(), failed=failed)
        if operation == "discard":
            assert failed is not None
            return session.discard(failed, harness.facts())
        plan, _ = session._measure(session.pipeline)
        return session._load(plan, harness.facts())

    if available:
        execute()
    else:
        with pytest.raises(SyncRefusedError):
            execute()
    assert len(harness.receiver.requests) == before + (
        4 if available and operation == "read" else 0
    )
    with psycopg.connect(harness.database.url("api_rw")) as api:
        count = api.execute(
            "select count(*) from sync_grant g join sync_authorization_request r "
            "on r.id=g.request_id where r.invocation_run_id=%s and r.operation=%s "
            "and g.consumed_at is not null",
            (harness.control.invocation_run_id, operation),
        ).fetchone()
    assert count is not None and bool(count[0]) == available


def test_pending_preview_can_name_failed_run(harness: Harness) -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    before = len(harness.receiver.requests)
    harness.invoke("preview", failed)
    assert (
        harness.session()
        .preview(harness.warehouse, harness.facts(), failed=failed)
        .rows
        == 4
    )
    assert len(harness.receiver.requests) == before
    assert harness.jobs.execute(
        "select args->>'failed_run_id' from job_request where run_id=%s",
        (harness.control.invocation_run_id,),
    ).fetchone() == (failed,)


def test_deployment_storage_cap_counts_two_syncs(harness: "Harness") -> None:
    expanded = replace(
        harness.definition,
        limits=replace(
            harness.definition.limits,
            storage_bytes=MAX_DEPLOYMENT_STORAGE_BYTES,
        ),
    )
    harness.definition = expanded
    harness.control.definition = expanded
    session = harness.session()
    for name in (harness.definition.name, "another_sync"):
        directory = harness.root / name
        directory.mkdir(mode=0o700, exist_ok=True)
        path = directory / "retained"
        with path.open("wb") as output:
            output.truncate(MAX_DEPLOYMENT_STORAGE_BYTES // 2 + 1)
        path.chmod(0o600)
    with pytest.raises(SyncRefusedError, match=r"sync\.storage_exceeded") as caught:
        session._admit_storage()
    assert caught.value.field == "storage.deployment_bytes"
    assert not harness.receiver.requests


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
@pytest.mark.parametrize("engine", ["bigquery", "snowflake"])
@pytest.mark.parametrize("operation", ["run", "preview", "resume"])
def test_cloud_refuses_before_admission(
    harness: Harness, engine: str, operation: str
) -> None:
    from warehouses.bigquery_support import CONFIG
    from warehouses.snowflake_support import SETTINGS

    from metrics_book_runner.warehouses import load_warehouse
    from metrics_book_runner.warehouses.snowflake import SnowflakeWarehouse

    warehouse = (
        load_warehouse(CONFIG)
        if engine == "bigquery"
        else SnowflakeWarehouse(**SETTINGS)
    )
    session = harness.session()
    with pytest.raises(SyncRefusedError) as caught:
        if operation == "resume":
            session.resume(warehouse, str(uuid4()), harness.facts())
        elif operation == "preview":
            session.preview(warehouse, harness.facts())
        else:
            session.run(warehouse, harness.facts())
    assert caught.value.code == "sync_warehouse_unsupported"
    with psycopg.connect(harness.database.url("migrator")) as connection:
        assert connection.execute(
            "select (select count(*) from sync_authorization_request),"
            "(select count(*) from sync_grant),"
            "(select count(*) from sync_quota),"
            "(select count(*) from audit_event)"
        ).fetchone() == (0, 0, 0, 1)
        assert connection.execute(
            "select action,status,decision,rows,bytes from audit_event"
        ).fetchall() == [("sync_verification", "ok", "allow", None, None)]
    assert not harness.receiver.requests


def test_real_load_and_successful_payload_cleanup(harness: "Harness") -> None:
    report = harness.session().run(harness.warehouse, harness.facts())
    assert (report.rows, report.requests, report.callback_requests) == (4, 4, 2)
    assert len(harness.receiver.requests) == len(harness.receiver.effects) == 4
    assert harness.results() == ["ok"] * 4
    assert not harness.session().pipeline.has_pending_data
    assert not list(harness.root.rglob("trace.pickle"))
    assert all(
        b"synthetic/destination" not in p.read_bytes()
        for p in harness.root.rglob("*")
        if p.is_file()
    )
    assert all(
        b"1.2345" not in (gzip.decompress(data) if data[:2] == b"\x1f\x8b" else data)
        for p in harness.root.rglob("*")
        if p.is_file()
        for data in [p.read_bytes()]
    )


def test_two_syncs_launch_sequentially_against_synthetic_https_receiver(
    harness: "Harness",
) -> None:
    first = harness.session().run(harness.warehouse, harness.facts())
    assert first.rows == 4
    records.finish_run(harness.jobs, harness.control.invocation_run_id, "passed", None)
    second_root = harness.root / "customers"
    second_root.mkdir(mode=0o700)
    second = Harness(
        harness.database,
        second_root,
        harness.warehouse,
        harness.source,
        harness.consumer,
        harness.writer,
        harness.jobs,
        harness.receiver,
        name="customers",
    )
    assert not harness.session().pipeline.has_pending_data
    assert second.session().run(harness.warehouse, second.facts()).rows == 4
    assert len(harness.receiver.requests) == 8
    assert len(harness.receiver.effects) == 4
    assert harness.results() == ["ok"] * 8
    assert not second.session().pipeline.has_pending_data


def test_partial_acceptance_replays_without_duplicate_effects(
    harness: "Harness",
) -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    assert harness.session().status(harness.facts()).possible_ambiguity
    with pytest.raises(SyncRefusedError, match=r"sync\.pending_load"):
        harness.session().run(harness.warehouse, harness.facts())
    harness.receiver.mode = "ok"
    harness.invoke("resume", failed)
    harness.session().resume(harness.warehouse, failed, harness.facts())
    assert len(harness.receiver.requests) > len(harness.receiver.effects) == 4
    assert harness.receiver.side_effects == 4


def test_audited_discard_sends_nothing(harness: "Harness") -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    sent = len(harness.receiver.requests)
    harness.invoke("discard", failed)
    before = harness.session().status(harness.facts()).bytes
    harness.session().discard(failed, harness.facts())
    assert harness.session().status(harness.facts()).aborted_packages > 0
    harness.passed(None)
    status = harness.session().status(harness.facts())
    assert not status.pending and status.bytes > 0 and before > 0
    assert len(harness.receiver.requests) == sent
    assert harness.results()[-1] == "ok"
    assert_no_payload(harness.root)


def test_failed_discard_can_be_observed_and_discarded_again(harness: Harness) -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    sent = len(harness.receiver.requests)
    harness.invoke("discard", failed)
    harness.session().discard(failed, harness.facts())
    harness.fail()
    assert harness.session().status(harness.facts()).aborted_packages > 0
    harness.invoke("discard", failed)
    harness.session().discard(failed, harness.facts())
    harness.passed(None)
    assert not harness.session().status(harness.facts()).pending
    assert_no_payload(harness.root)
    assert len(harness.receiver.requests) == sent and harness.results()[-1] == "ok"


def test_discard_erases_packages_without_recorded_load_ids(harness: Harness) -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.control.invocation_run_id
    harness.jobs.execute(
        "update run set status='failed',finished_at=now() where id=%s", (failed,)
    )
    assert not any(f.load_ids for f in harness.facts())
    sent = len(harness.receiver.requests)
    harness.invoke("discard", failed)
    harness.session().discard(failed, harness.facts())
    harness.passed(None)
    status = harness.session().status(harness.facts())
    assert_no_payload(harness.root)
    assert status.aborted_packages == 0 and len(harness.receiver.requests) == sent


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_aborted_package_erase_has_a_coded_refusal(harness: Harness) -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    harness.invoke("discard", failed)
    session = harness.session()
    session.discard(failed, harness.facts())
    harness.passed(None)
    load_id = session.pipeline.list_completed_load_packages()[0]
    package = Path(session.pipeline.get_load_package_info(load_id).package_path)
    package.chmod(0o500)
    try:
        with pytest.raises(SyncRefusedError, match=r"sync\.state_insecure") as caught:
            session.status(harness.facts())
        assert caught.value.field == "state.errno" and caught.value.value == 13
        assert caught.value.rule and caught.value.suggestion
    finally:
        package.chmod(0o700)


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_unremovable_preview_scratch_has_a_coded_refusal(harness: Harness) -> None:
    scratch = harness.root / "orders.preview.leftover"
    scratch.mkdir(mode=0o700)
    (scratch / "payload").touch(mode=0o600)
    scratch.chmod(0o500)
    try:
        with pytest.raises(SyncRefusedError, match=r"sync\.state_insecure") as caught:
            harness.session()
        assert caught.value.field == "state.errno" and caught.value.value == 13
        assert caught.value.rule and caught.value.suggestion
    finally:
        scratch.chmod(0o700)


def test_changed_bindings_and_lost_state_refuse(harness: "Harness") -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    harness.invoke("resume", failed)
    changed = harness.session()
    changed.control.definition_digest = "c" * 64
    with pytest.raises(SyncRefusedError, match=r"sync\.definition_changed"):
        changed.resume(harness.warehouse, failed, harness.facts())
    harness.control.definition_digest = "b" * 64
    harness.root.rename(harness.root.with_name("lost-state"))
    harness.root.mkdir(mode=0o700)
    with pytest.raises(SyncRefusedError, match=r"sync\.state_lost"):
        harness.session().resume(harness.warehouse, failed, harness.facts())


@pytest.mark.parametrize("revoked", [False, True], ids=["consumed", "revoked"])
def test_revoked_and_consumed_grants_never_send(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, revoked: bool
) -> None:
    consume = harness.control.consume

    def refuse(grant: Any) -> None:
        if revoked:
            with psycopg.connect(
                harness.database.url("api_rw"), autocommit=True
            ) as api:
                api.execute("select sync_revoke(%s)", (grant.grant_id,))
        else:
            consume(grant)
        consume(grant)

    monkeypatch.setattr(harness.control, "consume", refuse)
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    assert not harness.receiver.requests


def test_revocation_between_callbacks_refuses_further_sends(harness: Harness) -> None:
    def revoke() -> None:
        with psycopg.connect(harness.database.url("api_rw"), autocommit=True) as api:
            api.execute(
                "select sync_verify(false,'example/repository','main',%s,%s,%s,300)",
                ("a" * 40, "b" * 64, "b" * 64),
            )

    harness.receiver.hook = revoke
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    assert len(harness.receiver.requests) == 1


def test_database_metadata_refusal_uses_shared_safe_code(harness: Harness) -> None:
    with pytest.raises(SyncRefusedError, match=r"sync\.invalid"):
        harness.control._ordinal = -1
        harness.session().run(harness.warehouse, harness.facts())
    assert not harness.receiver.requests


def test_audit_failure_after_acceptance_is_a_failed_run_fact(harness: Harness) -> None:
    harness.receiver.hook = harness.writer.close
    with pytest.raises(SyncRefusedError, match=r"sync\.result_failed") as caught:
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail(str(caught.value))
    assert harness.session().status(harness.facts()).possible_ambiguity
    assert len(harness.receiver.effects) == 1 and harness.results() == []
    url = harness.database.url("jobs_rw").replace(
        "jobs_rw:jobs_rw_test", "sync_result_writer:synthetic_writer"
    )
    with psycopg.connect(url, autocommit=True) as writer:
        harness.writer = writer
        harness.receiver.hook = None
        harness.invoke("resume", failed)
        report = harness.session().resume(harness.warehouse, failed, harness.facts())
        harness.passed(report)
        assert not harness.session().status(harness.facts()).possible_ambiguity


def test_expired_handoff_refuses_consumption(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    consume = harness.control.consume

    def expired(grant: Any) -> None:
        time.sleep(2.1)
        consume(grant)

    monkeypatch.setattr(harness.control, "consume", expired)
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    assert not harness.receiver.requests


def test_pending_plan_uses_real_dlt_checkpoint_offsets(harness: Harness) -> None:
    def partial_after_first_callback() -> None:
        if len(harness.receiver.requests) == 3:
            harness.receiver.mode = "partial"

    harness.receiver.hook = partial_after_first_callback
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    harness.invoke("preview", failed)
    report = harness.session().preview(
        harness.warehouse, harness.facts(), failed=failed
    )
    assert (report.rows, report.requests, report.callback_sizes) == (2, 2, (2,))


@pytest.mark.parametrize(
    "harness",
    [("duckdb", 90, "replay"), ("postgres", 90, "replay")],
    indirect=True,
    ids=["duckdb", "postgres"],
)
def test_crash_after_acceptance_before_checkpoint_replays_safely(
    harness: Harness, upserts: tuple[Upserts, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    script = r"""
import asyncio,json,os,ssl,sys
from pathlib import Path
from dataclasses import asdict
sys.path.insert(0, sys.argv[1])
sys.path.insert(0, str(Path(sys.argv[1]).parents[1] / "testkit/src"))
from sync_destination_security_test import DESCRIPTOR
from metrics_book.project.syncs import SyncDefinition,SyncDestination,SyncLimits
from metrics_book_runner import sync_sender,sync_destination
from metrics_book_runner.sync_control import SyncControl,RunFact
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse
from metrics_book_runner.warehouses.export import PublishedInput
import psycopg
c=json.load(sys.stdin)
os.umask(0o077)
os.environ['RUNTIME__DLTHUB_TELEMETRY']='false'
os.environ['DLT_DATA_DIR']=c['root']
sync_sender.ADAPTERS=sync_destination.ADAPTERS=(DESCRIPTOR,)
async def resolve(host): return ['8.8.8.8']
async def connect(address,host):
    return await asyncio.open_connection('127.0.0.1',c['port'],
        ssl=ssl.create_default_context(cafile=c['certificate']),server_hostname=host)
sync_sender._resolve=resolve
sync_sender._connect=connect
source=PublishedInput(c['source'],'a'*40,'model.project.fct_orders',tuple(c['columns']),('order_id',),c['evidence'].encode())
definition=SyncDefinition('orders','data@example.com','sync_orders',source.model_id,c['fields'],('order_id',),SyncDestination('fixture','https://public.test',()),'manual',SyncLimits(**c['limits']))
with (psycopg.connect(c['consumer'],autocommit=True) as consumer,
      psycopg.connect(c['writer'],autocommit=True) as writer):
    control=SyncControl(consumer,writer,definition,source,c['invocation'],'b'*64,source.columns)
    session=sync_destination._Session(Path(c['root']),control,'synthetic/destination+credential=',owner_uid=os.getuid(),owner_gid=os.getgid())
    warehouse=(DuckdbWarehouse(build_path=Path(c['build']),marts=Path(c['marts']))
        if c['warehouse']=='duckdb' else PostgresWarehouse(url=c['warehouse_url']))
    facts=[RunFact(**dict(fact,load_ids=tuple(fact['load_ids'])))
        for fact in c['facts']]
    if c['mode']=='run': session.run(warehouse,facts)
    else:
        before=session.status(facts)
        assert before.pending is True and before.possible_ambiguity is True
        report=session.resume(warehouse,c['failed'],facts)
        print(json.dumps(asdict(report)))
"""
    receiver, certificate = upserts
    receiver.mode = "crash"
    data = {
        "root": str(harness.root),
        "source": harness.source.run_id,
        "evidence": harness.source.evidence.decode(),
        "invocation": harness.control.invocation_run_id,
        "port": receiver.server_port,
        "certificate": str(certificate),
        "warehouse": harness.warehouse.type,
        "columns": harness.source.columns,
        "fields": dict(harness.definition.columns),
        "limits": asdict(harness.definition.limits),
        "mode": "run",
        "facts": [asdict(fact) for fact in harness.facts()],
        "consumer": harness.database.url("jobs_rw").replace(
            "jobs_rw:jobs_rw_test", "sync_grant_consumer:synthetic_consumer"
        ),
        "writer": harness.database.url("jobs_rw").replace(
            "jobs_rw:jobs_rw_test", "sync_result_writer:synthetic_writer"
        ),
    }
    if isinstance(harness.warehouse, DuckdbWarehouse):
        data.update(
            build=str(harness.warehouse.build_path), marts=str(harness.warehouse.marts)
        )
    else:
        data["warehouse_url"] = harness.warehouse.url
    with subprocess.Popen(
        [sys.executable, "-c", script, str(REPOSITORY / "stack/runner/tests")],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as process:
        assert process.stdin is not None
        process.stdin.write(json.dumps(data).encode())
        process.stdin.close()
        try:
            assert receiver.accepted.wait(15)
        finally:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=10)
            receiver.release.set()
    assert harness.results() == [] and len(receiver.effects) == 1
    failed = harness.fail()
    receiver.mode = "ok"
    before = harness.session().status(harness.facts())
    assert before.pending is True
    assert before.possible_ambiguity is True
    monkeypatch.syspath_prepend(str(REPOSITORY / "stack/runner/tests/warehouses"))
    from warehouses.published_export_security_test import rotate

    from metrics_book_runner.warehouses import duckdb as duckdb_module

    monkeypatch.setattr(duckdb_module, "READER_GRACE_SECONDS", 0)
    rotate(harness.warehouse, harness.source)
    assert harness.source.run_id in harness.warehouse.prune_published().removed
    harness.invoke("resume", failed, age_quota=False)
    # Only quota admission time and its corresponding deadline move. Verification
    # and the resumed invocation's grants are fresh, real API-issued authority.
    # The paired deadline preserves sync_quota_bounds_check's duration bound.
    with psycopg.connect(harness.database.url("migrator")) as maintenance:
        maintenance.execute(
            "update sync_quota "
            "set started_at=statement_timestamp()-interval '901 seconds',"
            "deadline=statement_timestamp()-interval '601 seconds' "
            "where invocation_run_id=%s",
            (failed,),
        )
    data.update(
        mode="resume",
        failed=failed,
        invocation=harness.control.invocation_run_id,
        facts=[asdict(fact) for fact in harness.facts()],
    )
    # A new interpreter reopens the crashed process's retained package and dlt
    # checkpoint. No pipeline or session object survives between these workers.
    resumed = subprocess.run(
        [sys.executable, "-c", script, str(REPOSITORY / "stack/runner/tests")],
        input=json.dumps(data),
        text=True,
        capture_output=True,
        timeout=60,
        check=False,
    )
    assert resumed.returncode == 0, resumed.stderr
    result = json.loads(resumed.stdout)
    result["load_ids"] = tuple(result["load_ids"])
    report = DeliveryResult(**result)
    assert report.acknowledged_rows == 4
    assert harness.results() == ["ok"] * 4
    harness.passed(report)
    assert len(receiver.requests) == 5 and receiver.side_effects == 4
    deliveries = receiver.deliveries
    assert len(deliveries) == 5
    original = harness.source.run_id
    assert all(
        event["credential_ok"] and event["body"]["generation"] == original
        for event in deliveries
    )
    assert {path: json.loads(body) for path, body in receiver.effects.items()} == {
        event["path"]: event["body"] for event in deliveries
    }
    recovered = harness.session().status(harness.facts())
    assert recovered.pending is False
    assert recovered.possible_ambiguity is False


def test_missing_payload_file_is_not_a_smaller_success(harness: Harness) -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    pipeline = harness.session().pipeline
    package = pipeline.get_load_package_info(
        pipeline.list_normalized_load_packages()[0]
    )
    job = next(
        job
        for jobs in package.jobs.values()
        for job in jobs
        if job.job_file_info.table_name == "records"
    )
    # Isolate a real payload file; checkpoint state still comes only from dlt.
    Path(job.file_path).rename(harness.root.parent / "isolated-payload")
    sent = len(harness.receiver.requests)
    harness.invoke("resume", failed)
    with pytest.raises(SyncRefusedError, match=r"sync\.state_lost"):
        harness.session().resume(harness.warehouse, failed, harness.facts())
    assert len(harness.receiver.requests) == sent


def test_insecure_state_refuses_before_authorization(harness: Harness) -> None:
    harness.root.chmod(0o755)
    with pytest.raises(SyncRefusedError, match=r"sync\.state_insecure"):
        harness.session()
    harness.root.chmod(0o700)
    inaccessible = harness.root / "inaccessible"
    inaccessible.mkdir(mode=0o000)
    try:
        with pytest.raises(SyncRefusedError, match=r"sync\.state_insecure"):
            harness.session()
    finally:
        inaccessible.chmod(0o700)
    assert not harness.receiver.requests


def test_missing_newest_package_cannot_hide_behind_loaded_history(
    harness: Harness,
) -> None:
    first = harness.session().run(harness.warehouse, harness.facts())
    original = harness.control.invocation_run_id
    harness.jobs.execute("update run set status='passed' where id=%s", (original,))
    with psycopg.connect(harness.database.url("migrator")) as maintenance:
        maintenance.execute(
            "update sync_quota set started_at=started_at-interval '1 day',"
            "deadline=deadline-interval '1 day' where invocation_run_id=%s",
            (original,),
        )
    harness.invoke("run")
    harness.receiver.mode = "partial"
    session = harness.session()
    with pytest.raises(SyncRefusedError):
        session.run(harness.warehouse, harness.facts())
    failed = harness.fail()
    pending = session.pipeline.list_normalized_load_packages()
    assert pending and session.pipeline.list_completed_load_packages() == list(
        first.load_ids
    )
    path = Path(session.pipeline.get_load_package_info(pending[0]).package_path)
    path.rename(harness.root.parent / "lost-package")
    sent = len(harness.receiver.requests)
    for action in (
        lambda: harness.session().status(harness.facts()),
        lambda: harness.session().run(harness.warehouse, harness.facts()),
        lambda: harness.session().resume(harness.warehouse, failed, harness.facts()),
        lambda: harness.session().preview(harness.warehouse, harness.facts()),
    ):
        with pytest.raises(SyncRefusedError, match=r"sync\.state_lost"):
            action()
    harness.invoke("discard", failed)
    session.directory.rename(harness.root.parent / "lost-directory")
    with pytest.raises(SyncRefusedError, match=r"sync\.state_lost"):
        harness.session().discard(failed, harness.facts())
    assert not session.directory.exists()
    assert len(harness.receiver.requests) == sent


@pytest.mark.parametrize(
    "harness", [("postgres", 90, "duplicate_key")], ids=["postgres"], indirect=True
)
def test_invalid_last_selected_key_sends_zero_rows(harness: Harness) -> None:
    with pytest.raises(SyncRefusedError, match=r"sync\.contract"):
        harness.session().run(harness.warehouse, harness.facts())
    assert harness.receiver.requests == [] and harness.results() == []


@pytest.mark.parametrize("exception", [AssertionError, ValueError])
def test_installed_dlt_terminal_wrapper_and_periodic_fifth_retry(
    tmp_path: Path,
    exception: type[Exception],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from dlt.pipeline.exceptions import PipelineStepFailed

    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    calls = 0

    @dlt.destination(batch_size=1)
    def destination(items: Any, table: Any) -> None:
        nonlocal calls
        calls += 1
        raise exception("sanitized fixture failure")

    dlt.config["enable_runtime_trace"] = False
    pipeline = dlt.pipeline(
        pipeline_name="retry_contract",
        pipelines_dir=str(tmp_path),
        destination=destination(),
    )
    pipeline.extract([{"id": "one"}], table_name="records")
    pipeline.normalize()
    with pytest.raises(PipelineStepFailed):
        pipeline.load(workers=1, raise_on_failed_jobs=True)
    assert pipeline.has_pending_data
    assert calls == (1 if exception is AssertionError else 5)
    if exception is ValueError:
        with pytest.raises(PipelineStepFailed):
            pipeline.load(workers=1, raise_on_failed_jobs=True)
        assert calls == 10


@pytest.mark.parametrize("harness", [("duckdb", 1), ("postgres", 1)], indirect=True)
def test_expiry_before_normalized_handoff_sends_zero(
    harness: Harness,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session = harness.session()
    extract = session._extract

    def delayed(pipeline: Any, plan: Any) -> None:
        extract(pipeline, plan)
        time.sleep(1.1)

    monkeypatch.setattr(session, "_extract", delayed)
    with pytest.raises(SyncRefusedError):
        session.run(harness.warehouse, harness.facts())
    assert not session.pipeline.has_pending_data
    assert_no_payload(harness.root)
    failed = harness.fail("sync.deadline")
    assert failed and not session.status(harness.facts()).possible_ambiguity
    assert not harness.receiver.requests and not harness.results()


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_dlt_retries_consume_the_same_database_request_cap(harness: Harness) -> None:
    harness.definition = replace(
        harness.definition, limits=replace(harness.definition.limits, callback_rows=4)
    )
    harness.control.definition = harness.definition

    def reject_last_part() -> None:
        harness.receiver.mode = (
            "retry" if len(harness.receiver.requests) % 4 == 0 else "ok"
        )

    harness.receiver.hook = reject_last_part
    with pytest.raises(SyncRefusedError, match=r"sync\.quota_exceeded"):
        harness.session().run(harness.warehouse, harness.facts())
    assert len(harness.receiver.requests) == 16
    assert harness.receiver.side_effects == 4
    with psycopg.connect(harness.database.url("api_rw")) as api:
        assert api.execute("select attempted_requests from sync_quota").fetchone() == (
            16,
        )


def test_status_and_first_pre_extraction_failure_have_no_lost_state(
    harness: Harness,
) -> None:
    session = harness.session()
    assert not session.status(harness.facts()).pending
    assert not session.directory.exists()
    harness.jobs.execute(
        "update run set status='failed',finished_at=now() where id=%s",
        (harness.control.invocation_run_id,),
    )
    harness.invoke("run")
    assert harness.session().run(harness.warehouse, harness.facts()).rows == 4


@pytest.mark.parametrize("operation", ["run", "preview"])
@pytest.mark.parametrize(
    "harness",
    [("duckdb", 90, "oversized"), ("postgres", 90, "oversized")],
    ids=["duckdb", "postgres"],
    indirect=True,
)
def test_oversized_published_input_sends_nothing(
    harness: Harness, operation: str
) -> None:
    warehouse = harness.warehouse
    if operation == "preview":
        harness.invoke("preview")
    session = harness.session()
    with pytest.raises(SyncRefusedError, match=r"sync\.limit_exceeded") as caught:
        if operation == "run":
            session.run(warehouse, harness.facts())
        else:
            session.preview(warehouse, harness.facts())
    assert not session.pipeline.has_pending_data
    assert caught.value.value == 13
    assert harness.receiver.requests == [] and harness.results() == []


def test_impossible_plan_aborts_before_pending_work(harness: Harness) -> None:
    harness.definition = replace(
        harness.definition,
        limits=replace(
            harness.definition.limits,
            max_requests=5,
            retry_requests=2,
            max_rows=6,
            max_bytes=65536,
        ),
    )
    harness.control.definition = harness.definition
    session = harness.session()
    with pytest.raises(SyncRefusedError, match=r"sync\.limit_exceeded") as caught:
        session.run(harness.warehouse, harness.facts())
    assert caught.value.field and caught.value.rule and caught.value.suggestion
    assert not session.pipeline.has_pending_data
    assert not session.status(harness.facts()).possible_ambiguity
    assert not harness.receiver.requests


@pytest.mark.parametrize(
    "credential",
    ["", "bad\ncredential", "x" * 8193],
    ids=["empty", "newline", "oversized"],
)
@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_bad_credential_never_admits_a_grant(harness: Harness, credential: str) -> None:
    with pytest.raises(SyncRefusedError):
        _Session(
            harness.root,
            harness.control,
            credential,
            owner_uid=os.getuid(),
            owner_gid=os.getgid(),
        ).run(harness.warehouse, harness.facts())
    with psycopg.connect(harness.database.url("api_rw")) as api:
        assert api.execute(
            "select count(*) from sync_authorization_request"
        ).fetchone() == (0,)
    assert not harness.receiver.requests


@pytest.mark.parametrize("failed", [False, True])
def test_publish_during_slow_or_failed_https_delivery(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, failed: bool
) -> None:
    from concurrent.futures import ThreadPoolExecutor

    monkeypatch.syspath_prepend(str(REPOSITORY / "stack/runner/tests/warehouses"))
    from warehouses.published_export_security_test import rotate

    release = threading.Event()
    # The first reply is slow but inside the sender's five seconds per request:
    # held longer, it would be a timeout, and the test a race against the host.
    harness.receiver.hook = lambda: release.wait(2)
    harness.receiver.mode = "ok"
    authorize, sends = harness.control.authorize, 0

    def between_records(operation: Operation, *args: int) -> object:
        nonlocal sends
        sends += operation == "send"
        if sends == 2 and operation == "send":
            # The delivery holds its read of the source generation here, with a
            # record sent and three to go, for as long as publish and prune take.
            assert release.wait(300)
        return authorize(operation, *args)

    monkeypatch.setattr(harness.control, "authorize", between_records)
    with ThreadPoolExecutor(max_workers=1) as pool:
        delivery = pool.submit(
            lambda: harness.session().run(harness.warehouse, harness.facts())
        )
        try:
            assert harness.receiver.accepted.wait(15)
            rotate(harness.warehouse, harness.source)
            assert harness.warehouse.current_run() != harness.source.run_id
            pruned = harness.warehouse.prune_published()
            assert harness.source.run_id not in pruned.removed
            harness.receiver.mode = "partial" if failed else "ok"
        finally:
            release.set()
        if failed:
            with pytest.raises(SyncRefusedError):
                delivery.result(timeout=20)
        else:
            assert delivery.result(timeout=20).acknowledged_rows == 4
    assert harness.warehouse.current_run() != harness.source.run_id


def test_retained_delivery_survives_real_generation_prune(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner import sync_control

    original_refusal = sync_control._refusal

    def diagnosed(error: psycopg.Error) -> SyncRefusedError:
        refused = original_refusal(error)
        if error.sqlstate == "55P03":
            context = error.diag.context or ""
            origin = (
                "coordination_lock"
                if "sync_lock()" in context
                else "active_quota"
                if "sync_consume(" in context
                and error.diag.message_primary == "Sync busy"
                else "other_lock"
            )
            refused.add_note("sync_busy_origin=" + origin)
            refused.add_note("sync_lock_holders=" + repr(sync_lock_holders(harness)))
        return refused

    monkeypatch.setattr(sync_control, "_refusal", diagnosed)
    monkeypatch.syspath_prepend(str(REPOSITORY / "stack/runner/tests/warehouses"))
    from warehouses.published_export_security_test import rotate

    from metrics_book_runner.warehouses import duckdb as duckdb_module

    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    harness.jobs.execute(
        "select pg_advisory_lock(hashtext(%s),hashtext(%s))",
        ("metrics_book.run", harness.control.invocation_run_id),
    )
    monkeypatch.setattr(duckdb_module, "READER_GRACE_SECONDS", 0)
    rotate(harness.warehouse, harness.source)
    assert harness.source.run_id in harness.warehouse.prune_published().removed
    harness.invoke("preview", failed)
    report = harness.session().preview(
        harness.warehouse, harness.facts(), failed=failed, local=True, preview_rows=1
    )
    assert b"1.2345" in report.local_rows[0]
    harness.invoke("resume", failed)
    harness.receiver.mode = "ok"
    with psycopg.connect(harness.database.url("migrator"), autocommit=True) as observer:
        assert observer.execute(
            "select count(*) from sync_quota active join run "
            "on run.id=active.invocation_run_id "
            "where run.status='running' and active.deadline>clock_timestamp()"
        ).fetchone() == (0,)
        assert observer.execute(
            "select count(*) from sync_grant granted join sync_authorization_request "
            "pending on pending.id=granted.request_id where pending.source_run_id=%s "
            "and pending.operation in ('read','preview') "
            "and granted.consumed_at is not null "
            "and granted.released_at is null and granted.revoked_at is null "
            "and granted.expires_at>clock_timestamp()",
            (harness.source.run_id,),
        ).fetchone() == (0,)
    assert (
        harness.session().resume(harness.warehouse, failed, harness.facts()).rows == 4
    )
    assert harness.receiver.side_effects == 4


@pytest.mark.parametrize("binding", ["source", "deadline"])
@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_retained_handoff_rechecks_consumed_binding_and_preflight(
    harness: Harness, binding: str
) -> None:
    lease = harness.control.lease("read")
    lease.start(harness.source, preflight_seconds=1)
    source = harness.source
    if binding == "source":
        source = replace(source, run_id=str(uuid4()))
    else:
        time.sleep(1.1)
    with pytest.raises(WarehouseError):
        lease.handoff_retained(source)
    assert not lease._released
    assert not harness.receiver.requests


@pytest.mark.parametrize(
    "harness", [("postgres", 90, "single_row")], ids=["postgres"], indirect=True
)
def test_repeated_deliveries_retain_bounded_loaded_packages(
    harness: Harness,
) -> None:
    # Retention keeps eight loaded packages, so 24 deliveries cross the bound
    # twice over. State must stop growing once retention holds: delivery 24
    # leaves no more entries than delivery 12. Retained package metadata holds
    # timestamps and counters that vary by a few bytes, so bytes may grow by at
    # most 1 KiB in 12 deliveries; reaching the 32 MiB cap by delivery 300
    # needed about 100 KB per delivery.
    deliveries, steady = 24, 12
    footprints: dict[int, tuple[int, int]] = {}
    with (
        psycopg.connect(
            harness.database.url("migrator"), autocommit=True
        ) as maintenance,
        psycopg.connect(harness.database.url("api_rw"), autocommit=True) as api,
    ):
        for index in range(deliveries):
            if index:
                maintenance.execute(
                    "update sync_quota set started_at=started_at-interval '1 day',"
                    "deadline=deadline-interval '1 day'"
                )
                harness.invoke("run")
            api.execute(
                "select sync_verify(true,'example/repository','main',%s,%s,%s,300)",
                ("a" * 40, "b" * 64, "b" * 64),
            )
            session = harness.session()
            harness.passed(session.run(harness.warehouse, harness.facts()))
            assert not session.status(harness.facts()).pending
            assert len(session.pipeline.list_completed_load_packages()) <= 8
            if index + 1 in (steady, deliveries):
                footprints[index + 1] = state_footprint(harness.root)
    assert len(harness.receiver.requests) == deliveries
    assert harness.receiver.side_effects == 1
    assert footprints[deliveries][0] <= footprints[steady][0], footprints
    assert footprints[deliveries][1] - footprints[steady][1] <= 1024, footprints


def state_footprint(root: Path) -> tuple[int, int]:
    """Count every entry and regular-file byte under the sync state root."""
    entries = size = 0
    for path in root.rglob("*"):
        entries += 1
        if path.is_file() and not path.is_symlink():
            size += path.stat().st_size
    return entries, size


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
@pytest.mark.parametrize("cap", ["entries", "bytes"])
def test_entry_cap_is_per_sync_and_has_an_actionable_refusal(
    harness: Harness, cap: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner import sync_preview

    # This probe isolates the per-sync budget while retaining an oversized peer.
    monkeypatch.setattr(
        sync_preview,
        "MAX_DEPLOYMENT_STORAGE_BYTES",
        harness.definition.limits.storage_bytes * 3,
    )
    other = harness.root / "other_sync"
    other.mkdir(mode=0o700)
    for index in range(4097):
        (other / str(index)).touch(mode=0o600)
    large = other / "large"
    large.touch(mode=0o600)
    with large.open("wb") as output:
        output.truncate(harness.definition.limits.storage_bytes + 1)
    harness.passed(harness.session().run(harness.warehouse, harness.facts()))
    assert len(harness.receiver.requests) == 4
    assert harness.session().status(harness.facts()).bytes < large.stat().st_size
    if cap == "entries":
        for index in range(4097):
            (harness.root / "orders" / str(index)).touch(mode=0o600)
    else:
        own = harness.root / "orders" / "large"
        own.touch(mode=0o600)
        with own.open("wb") as output:
            output.truncate(harness.definition.limits.storage_bytes + 1)
    with pytest.raises(SyncRefusedError, match=r"sync\.storage_exceeded") as caught:
        harness.session().run(harness.warehouse, harness.facts())
    assert caught.value.field == "storage." + cap
    assert caught.value.value > (4096 if cap == "entries" else large.stat().st_size)
    assert caught.value.rule and caught.value.suggestion
    assert len(harness.receiver.requests) == 4


def test_latest_passed_fact_retains_all_its_steps_and_clears_old_ambiguity() -> None:
    from metrics_book_runner.sync_control import possible_ambiguity, require_packages

    facts = (
        RunFact("old", "failed", ("old-package",), result_failed=True, started_at=1),
        RunFact("passed", "passed", ("current-package",), started_at=2),
        RunFact("passed", "passed", started_at=2),
        RunFact("new", "failed", attempted_requests=0, started_at=3),
        RunFact("new", "failed", started_at=3),
    )
    assert not possible_ambiguity(facts, True)
    require_packages(facts, {"current-package"})
    with pytest.raises(SyncRefusedError, match=r"sync\.state_lost"):
        require_packages(facts, set())


@pytest.mark.parametrize(
    "outcome,result_failed", [("ambiguous", False), ("failed", False), (None, True)]
)
def test_unknown_attempts_override_a_same_run_zero_count(
    outcome: str | None, result_failed: bool
) -> None:
    from metrics_book_runner.sync_control import possible_ambiguity

    facts = (
        RunFact("run", "failed", attempted_requests=0),
        RunFact("run", "failed", outcome=outcome, result_failed=result_failed),
    )
    assert possible_ambiguity(facts, True)
    assert not possible_ambiguity(
        (
            RunFact(
                "run",
                "failed",
                attempted_requests=0,
                outcome=outcome,
                result_failed=result_failed,
            ),
        ),
        True,
    )


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_contending_delivery_lock_refuses_before_admitting(harness: Harness) -> None:
    with (
        sync_destination._sync_lock(harness.root, harness.definition.name),
        pytest.raises(SyncRefusedError, match=r"sync\.busy"),
        sync_destination._sync_lock(harness.root, harness.definition.name),
    ):
        harness.session().run(harness.warehouse, harness.facts())
    with psycopg.connect(harness.database.url("api_rw")) as api:
        assert api.execute(
            "select count(*) from sync_authorization_request"
        ).fetchone() == (0,)
    assert not harness.receiver.requests


@pytest.mark.parametrize("refusal", ["address", "http400"])
@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_definitive_sender_refusals_audit_actual_wire_bytes(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, refusal: str
) -> None:
    if refusal == "address":

        async def private(host: str) -> list[str]:
            return ["127.0.0.1"]

        monkeypatch.setattr(sync_sender, "_resolve", private)
    else:
        harness.receiver.mode = "refused"
    with pytest.raises(SyncRefusedError) as caught:
        harness.session().run(harness.warehouse, harness.facts())
    assert str(caught.value) == (
        "sync.destination_address" if refusal == "address" else "sync.contract"
    )
    sent = int(refusal != "address")
    wire_bytes = (len(harness.receiver.requests[0]) + 2) if sent else 0
    assert caught.value.attempted_requests == sent
    assert caught.value.attempted_bytes == wire_bytes
    assert caught.value.outcome == "refused"
    harness.fail(str(caught.value), attempted=sent, outcome=caught.value.outcome)
    assert not harness.session().status(harness.facts()).possible_ambiguity
    with psycopg.connect(harness.database.url("migrator")) as reader:
        assert reader.execute(
            "select status,rows,bytes from audit_event where action='sync_result'"
        ).fetchall() == [("refused", 0, wire_bytes)]
    assert not harness.receiver.effects


@pytest.mark.parametrize(
    "mode", ["oversized_response", "invalid_response", "accepted_429"]
)
@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_response_contract_failure_remains_ambiguous(
    harness: Harness, mode: str
) -> None:
    harness.receiver.mode = mode
    code = "sync.delivery_ambiguous" if mode == "accepted_429" else "sync.contract"
    with pytest.raises(SyncRefusedError, match=code) as caught:
        harness.session().run(harness.warehouse, harness.facts())
    attempts = 5 if mode == "accepted_429" else 1
    assert caught.value.attempted_requests == attempts
    assert caught.value.attempted_bytes > 0
    assert len(harness.receiver.requests) == attempts
    failed = harness.fail(code)
    assert harness.session().status(harness.facts()).possible_ambiguity
    assert harness.receiver.side_effects == 1
    with psycopg.connect(harness.database.url("migrator")) as reader:
        assert (
            reader.execute(
                "select status,rows,bytes from audit_event where action='sync_result'"
            ).fetchall()
            == [("ambiguous", 0, caught.value.attempted_bytes // attempts)] * attempts
        )
        assert reader.execute(
            "select attempted_requests,attempted_bytes from sync_quota "
            "where invocation_run_id=%s",
            (harness.control.invocation_run_id,),
        ).fetchone() == (attempts, caught.value.attempted_bytes)
    if mode == "accepted_429":
        harness.receiver.mode = "ok"
        harness.invoke("resume", failed)
        harness.session().resume(harness.warehouse, failed, harness.facts())
        assert harness.receiver.side_effects == len(harness.receiver.effects) == 4


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_malformed_retained_binding_consumes_no_discard_grant(harness: Harness) -> None:
    from dlt.common.storages import FileStorage
    from dlt.common.storages.load_package import PackageStorage
    from dlt.common.versioned_state import compress_state, decompress_state

    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    pipeline = harness.session().pipeline
    load_id = pipeline.list_normalized_load_packages()[0]
    info = pipeline.get_load_package_info(load_id)
    storage = PackageStorage(
        FileStorage(str(Path(info.package_path).parent)), info.state
    )
    state = storage.get_load_package_state(load_id)
    saved = decompress_state(state["pipeline_state"]["state"])
    saved["sources"]["published"]["binding"]["columns"] = []
    state["pipeline_state"]["state"] = compress_state(saved)
    storage.save_load_package_state(load_id, state)
    before = len(harness.receiver.requests)
    harness.invoke("discard", failed)
    with pytest.raises(SyncRefusedError, match=r"sync\.state_lost"):
        harness.session().discard(failed, harness.facts())
    assert pipeline.has_pending_data and len(harness.receiver.requests) == before
    with psycopg.connect(harness.database.url("api_rw")) as api:
        assert api.execute(
            "select count(*) from sync_grant g join sync_authorization_request r "
            "on r.id=g.request_id where r.operation='discard' "
            "and g.consumed_at is not null"
        ).fetchone() == (0,)


@pytest.mark.parametrize(
    ("masks", "reason"),
    [
        (None, "retained before masking"),
        ({"amount": {"mask": "null", "round_step": None}}, "retained masks mismatch"),
    ],
    ids=["before_masking", "other_masks"],
)
def test_a_retained_package_resumes_only_under_its_own_masks(
    harness: Harness, masks: dict[str, object] | None, reason: str
) -> None:
    """A package retained before the upgrade holds no masks, and one masked
    under other masks was masked differently: neither is ever previewed or
    resumed, so neither shows nor sends what the grant would mask. Both can
    still be discarded."""
    from dlt.common.storages import FileStorage
    from dlt.common.storages.load_package import PackageStorage
    from dlt.common.versioned_state import compress_state, decompress_state

    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    pipeline = harness.session().pipeline
    load_id = pipeline.list_normalized_load_packages()[0]
    info = pipeline.get_load_package_info(load_id)
    storage = PackageStorage(
        FileStorage(str(Path(info.package_path).parent)), info.state
    )
    state = storage.get_load_package_state(load_id)
    saved = decompress_state(state["pipeline_state"]["state"])
    binding = saved["sources"]["published"]["binding"]
    assert binding["masks"] == {}
    if masks is None:
        del binding["masks"]
    else:
        binding["masks"] = masks
    state["pipeline_state"]["state"] = compress_state(saved)
    storage.save_load_package_state(load_id, state)
    before = len(harness.receiver.requests)
    harness.invoke("preview", failed)
    with pytest.raises(SyncRefusedError, match=r"sync\.definition_changed") as caught:
        harness.session().preview(harness.warehouse, harness.facts(), failed=failed)
    assert caught.value.value == reason
    harness.invoke("resume", failed)
    with pytest.raises(SyncRefusedError, match=r"sync\.definition_changed") as caught:
        harness.session().resume(harness.warehouse, failed, harness.facts())
    assert caught.value.value == reason
    assert len(harness.receiver.requests) == before
    harness.invoke("discard", failed)
    harness.session().discard(failed, harness.facts())
    assert not harness.session().pipeline.has_pending_data


def assert_no_payload(root: Path) -> None:
    assert all(
        b"1.2345" not in (gzip.decompress(data) if data[:2] == b"\x1f\x8b" else data)
        for path in root.rglob("*")
        if path.is_file()
        for data in [path.read_bytes()]
    )


@pytest.mark.parametrize("harness", ["postgres"], indirect=True)
def test_killed_preview_scratch_is_swept_under_the_sync_lock(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness.invoke("preview")
    session = harness.session()
    measure = session._measure

    def killed(pipeline: Any) -> Any:
        measure(pipeline)
        os.kill(os.getpid(), signal.SIGKILL)

    monkeypatch.setattr(session, "_measure", killed)
    pid = os.fork()
    if pid == 0:
        try:
            with (
                psycopg.connect(
                    harness.consumer.info.dsn,
                    password="synthetic_consumer",
                    autocommit=True,
                ) as consumer,
                psycopg.connect(
                    harness.writer.info.dsn,
                    password="synthetic_writer",
                    autocommit=True,
                ) as writer,
                sync_destination._sync_lock(harness.root, "orders"),
            ):
                session.control = replace(
                    harness.control, consumer=consumer, writer=writer
                )
                session.preview(harness.warehouse, harness.facts())
        except Exception as error:
            sys.stderr.write(type(error).__name__ + "\n")
        os._exit(3)
    _, status = os.waitpid(pid, 0)
    assert os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
    leftovers = [p for p in harness.root.iterdir() if p.is_dir() and p.name != "orders"]
    assert len(leftovers) == 1
    with pytest.raises(AssertionError):
        assert_no_payload(harness.root)
    with sync_destination._sync_lock(harness.root, "orders"):
        harness.session()
    assert not any(path.exists() for path in leftovers)
    assert all(path.name.startswith("orders.preview.") for path in leftovers)
    assert_no_payload(harness.root)
    assert not harness.receiver.requests


@pytest.mark.parametrize("binding", ["principal", "origin", "fields"])
@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_grant_binding_mismatch_refuses_without_polling_again(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, binding: str
) -> None:
    from metrics_book_runner.warehouses.export import ReadLease

    if binding == "fields":
        harness.control.fields = ("amount",)
    elif binding == "principal":
        harness.control.definition = replace(harness.definition, principal="different")
    else:
        harness.control.definition = replace(
            harness.definition,
            destination=replace(
                harness.definition.destination, origin="https://different.test"
            ),
        )
    poll = ReadLease.poll
    calls = []

    def counted(*args: Any, **kwargs: Any) -> Any:
        try:
            return poll(*args, **kwargs)
        except WarehouseError:
            calls.append("pending")
            raise
        except SyncRefusedError:
            calls.append("mismatch")
            raise

    monkeypatch.setattr(ReadLease, "poll", counted)
    with pytest.raises(SyncRefusedError, match=r"sync\.definition_changed") as caught:
        harness.control.authorize("read", 4, 1024, 4)
    assert calls[-1] == "mismatch" and calls.count("mismatch") == 1
    assert caught.value.value is not None
    assert not harness.receiver.requests


@pytest.mark.parametrize(
    "harness", [("postgres", 90, "retirement")], ids=["postgres"], indirect=True
)
def test_retirement_keeps_both_packages_of_the_newest_passed_fact(
    harness: Harness,
) -> None:
    from metrics_book_runner.sync_preview import format_batches

    session = harness.session()
    with session._read(harness.warehouse, "read") as reader:
        plan = format_batches(
            reader.batches(),
            harness.definition.columns,
            harness.definition.primary_key,
            DESCRIPTOR,
            harness.definition.limits,
        )
        # Old versions retained this real preflight abort without any send.
        session._extract(session.pipeline, plan)
        legacy = set(session.pipeline.list_normalized_load_packages())
        session.pipeline.abort_packages()
        assert any(
            session.pipeline.get_load_package_info(i).state == "aborted" for i in legacy
        )
        for record in plan.records:
            session._extract(
                session.pipeline,
                replace(
                    plan,
                    records=(record,),
                    rows=1,
                    bytes=record.wire_bytes,
                    requests=1,
                    callback_requests=1,
                ),
            )
        normalized, _ = session._measure(session.pipeline)
        reader.handoff(normalized)
    result = session._load(normalized, harness.facts())
    harness.passed(result)
    ids = sorted(result.load_ids)
    assert len(ids) == 11
    facts = [replace(f, load_ids=(ids[0], ids[-1])) for f in harness.facts()]
    session._retire_loaded(facts)
    assert {ids[0], ids[-1]} <= set(session.pipeline.list_completed_load_packages())
    assert not legacy.intersection(session.pipeline.list_completed_load_packages())
    session.status(facts)
    assert_no_payload(harness.root)
    assert len(harness.receiver.requests) == 11


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
@pytest.mark.parametrize("stage", ["extracted", "normalized"])
def test_successful_load_with_real_pending_package_refuses_uncertain(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, stage: str
) -> None:
    session = harness.session()
    with session._read(harness.warehouse, "read") as reader:
        plan, _ = session.prepare(reader, session.pipeline)
    load = session.pipeline.load

    def unresolved(*args: Any, **kwargs: Any) -> Any:
        result = load(*args, **kwargs)
        if stage == "normalized":
            session._extract(session.pipeline, plan)
        else:
            session.pipeline.extract(
                [{"key": "synthetic", "body": "{}"}], table_name="records"
            )
        return result

    monkeypatch.setattr(session.pipeline, "load", unresolved)
    with pytest.raises(SyncRefusedError, match=r"sync\.uncertain") as caught:
        session._load(plan, harness.facts())
    assert session.pipeline.has_pending_data
    assert caught.value.field == "load_ids" and caught.value.value == 1
    assert caught.value.rule and caught.value.suggestion
    assert caught.value.attempted_requests == 4


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
def test_definitive_refusal_cannot_hide_an_earlier_ambiguous_attempt(
    harness: Harness,
) -> None:
    harness.receiver.mode = "retry_then_refuse"
    with pytest.raises(SyncRefusedError, match=r"sync\.contract") as caught:
        harness.session().run(harness.warehouse, harness.facts())
    assert caught.value.outcome == "ambiguous"
    assert caught.value.attempted_requests == 2 and caught.value.attempted_bytes > 0
    harness.fail(str(caught.value), attempted=2, outcome=caught.value.outcome)
    assert harness.session().status(harness.facts()).possible_ambiguity
    assert len(harness.receiver.requests) == 2 and harness.receiver.side_effects == 1
    with psycopg.connect(harness.database.url("migrator")) as reader:
        assert reader.execute(
            "select status,bytes from audit_event "
            "where action='sync_result' order by id"
        ).fetchall() == [
            ("ambiguous", caught.value.attempted_bytes // 2),
            ("refused", caught.value.attempted_bytes // 2),
        ]


@pytest.mark.parametrize(
    "field,maximum", [("packages", 4096), ("files", 4096), ("bytes", 67108864)]
)
@pytest.mark.parametrize("excess", [-1, 1])
def test_discard_preview_refuses_counts_outside_wire_bounds(
    field: str, maximum: int, excess: int
) -> None:
    counts = {"packages": 1, "files": 1, "bytes": 1}
    counts[field] = -1 if excess < 0 else maximum + 1
    with pytest.raises(SyncRefusedError, match=r"sync\.limit_exceeded"):
        sync_destination.DiscardPreview(str(uuid4()), **counts)


def test_discard_dry_run_keeps_payloads_and_delivery_records(harness: Harness) -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    harness.invoke("discard", failed)
    session = harness.session()
    before = {
        str(p.relative_to(harness.root)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in harness.root.rglob("*")
        if p.is_file()
    }
    results, sends = harness.results(), len(harness.receiver.requests)
    with psycopg.connect(harness.database.url("migrator")) as db:
        consumed = db.execute(
            "select id from sync_grant where consumed_at is not null order by id"
        ).fetchall()
        quotas = db.execute(
            "select invocation_run_id from sync_quota order by invocation_run_id"
        ).fetchall()
    preview = session.discard(failed, harness.facts(), dry_run=True)
    assert preview is not None and preview.failed_run_id == failed
    assert 0 < preview.packages <= preview.files <= 4096
    assert 0 < preview.bytes <= 64 * 1024**2
    assert harness.results() == results and len(harness.receiver.requests) == sends
    with psycopg.connect(harness.database.url("migrator")) as db:
        assert (
            consumed
            == db.execute(
                "select id from sync_grant where consumed_at is not null order by id"
            ).fetchall()
        )
        assert (
            quotas
            == db.execute(
                "select invocation_run_id from sync_quota order by invocation_run_id"
            ).fetchall()
        )
    assert before == {
        str(p.relative_to(harness.root)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in harness.root.rglob("*")
        if p.is_file()
    }


def sync_lock_holders(harness):
    with psycopg.connect(harness.database.url("postgres"), autocommit=True) as observer:
        return observer.execute(
            "select locks.pid,activity.usename,activity.state,activity.xact_start,"
            "activity.wait_event_type,activity.wait_event from pg_locks locks "
            "join pg_stat_activity activity using(pid) where locks.locktype='advisory' "
            "and locks.granted and locks.objsubid=1 and locks.classid::bigint="
            "((hashtextextended('metrics_book.sync',0)>>32)&4294967295) "
            "and locks.objid::bigint="
            "(hashtextextended('metrics_book.sync',0)&4294967295)"
        ).fetchall()


@pytest.mark.parametrize("harness", ["duckdb"], indirect=True)
@pytest.mark.parametrize(
    "outcome", ["released", "deadline", "quota", "expired", "closed", "admission"]
)
def test_read_consumption_keeps_busy_origin(harness, outcome):
    from concurrent.futures import ThreadPoolExecutor

    if outcome == "quota":
        first = harness.control.lease("read")
        first.start(harness.source)
        harness.invoke("run")
    lease = harness.control.lease("read")
    original = lease._database_error
    observed, errors, holders = threading.Event(), [], []

    def diagnosed(error):
        refused = original(error)
        errors.append(refused)
        if error.sqlstate == "55P03":
            holders.extend(sync_lock_holders(harness))
        observed.set()
        return refused

    lease._database_error = diagnosed
    if outcome == "closed":
        harness.consumer.close()
        with pytest.raises(SyncRefusedError) as caught:
            lease.start(harness.source)
        assert caught.value.code == "sync.uncertain" and len(errors) == 1
        return
    with psycopg.connect(harness.database.url("migrator"), autocommit=True) as holder:
        if outcome == "expired":
            holder.execute(
                "update sync_authorization_request set "
                "admitted_at=admitted_at-interval '1 day',"
                "deadline=deadline-interval '1 day' "
                "where id=(select request_id from sync_grant where id=%s)",
                (lease.grant_id,),
            )
        if outcome in ("released", "deadline", "admission"):
            holder.execute(
                "select pg_advisory_lock(hashtextextended('metrics_book.sync',0))"
            )
        try:
            with ThreadPoolExecutor(max_workers=1) as pool:
                started = pool.submit(
                    lease.start, harness.source, 60 if outcome == "admission" else 1
                )
                if outcome == "admission":
                    assert observed.wait(120)
                    holder.execute(
                        "select pg_sleep(greatest(0,extract(epoch from "
                        "deadline-clock_timestamp()))+0.05) from "
                        "sync_authorization_request where id=(select request_id "
                        "from sync_grant where id=%s)",
                        (lease.grant_id,),
                    )
                    holder.execute("select pg_advisory_unlock_all()")
                if outcome == "released":
                    assert observed.wait(120)
                    holder.execute(
                        "select pg_advisory_unlock("
                        "hashtextextended('metrics_book.sync',0))"
                    )
                    started.result()
                    assert lease._started and errors
                    assert holder.info.backend_pid in [row[0] for row in holders]
                else:
                    with pytest.raises(SyncRefusedError) as caught:
                        started.result()
                    expected = (
                        "coordination_lock"
                        if outcome in ("deadline", "admission")
                        else "active_quota"
                    )
                    if outcome == "expired":
                        assert (
                            caught.value.code == "sync.unavailable" and len(errors) == 1
                        )
                    else:
                        assert caught.value.field == "authorization." + expected
                        assert (
                            len(errors) > 1
                            if outcome in ("deadline", "admission")
                            else len(errors) == 1
                        )
                    assert holder.execute(
                        "select consumed_at from sync_grant where id=%s",
                        (lease.grant_id,),
                    ).fetchone() == (None,)
        finally:
            holder.execute("select pg_advisory_unlock_all()")
    assert harness.consumer.execute("show statement_timeout").fetchone() == ("1500ms",)
    assert not harness.receiver.requests


# A fixed test value, never a deployment's key.
MASKING_SECRET = "sync-masking-test-key-not-a-secret-0123456789"


@pytest.mark.parametrize(
    "harness", [("duckdb", 90, "masked"), ("postgres", 90, "masked")], indirect=True
)
def test_no_real_value_of_a_masked_column_reaches_the_destination(
    harness: "Harness",
) -> None:
    from decimal import Decimal

    from metrics_book_runner.sync_masking import ColumnMask, mask_value, masking_key

    harness.control.masking_secret = MASKING_SECRET
    report = harness.session().run(harness.warehouse, harness.facts())
    assert report.rows == len(harness.receiver.requests) == 4
    expected = mask_value(
        Decimal("1.2345"), ColumnMask("sha256"), masking_key(MASKING_SECRET)
    )
    for body in harness.receiver.requests:
        assert json.loads(body)["value"] == expected
        assert b"1.2345" not in body
    # Neither dlt's packages nor any state file holds the real value.
    assert all(
        b"1.2345" not in (gzip.decompress(data) if data[:2] == b"\x1f\x8b" else data)
        for p in harness.root.rglob("*")
        if p.is_file()
        for data in [p.read_bytes()]
    )
    with psycopg.connect(harness.database.url("migrator")) as connection:
        masks = [
            row[0]
            for row in connection.execute(
                "select distinct masks::text from sync_grant"
            ).fetchall()
        ]
    assert [json.loads(each) for each in masks] == [{"amount": {"mask": "sha256"}}]


@pytest.mark.parametrize("harness", [("duckdb", 90, "masked")], indirect=True)
def test_keyed_mask_without_the_key_refuses_before_any_row(
    harness: "Harness",
) -> None:
    with pytest.raises(SyncRefusedError) as caught:
        harness.session().run(harness.warehouse, harness.facts())
    assert caught.value.code == "sync.masking_key_missing"
    assert "mb secrets set SYNC_MASKING_KEY" in str(caught.value.suggestion)
    assert not harness.receiver.requests
    with psycopg.connect(harness.database.url("migrator")) as connection:
        consumed = connection.execute(
            "select count(*) from sync_grant where consumed_at is not null"
        ).fetchone()
    assert consumed == (0,)
