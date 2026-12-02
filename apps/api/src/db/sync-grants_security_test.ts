import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createLogger } from "../log.js";
import { setImmediate } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { syncDatabase, binding } from "../../test/sync-database.js";
import { roleUrl } from "../../test/database.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import {
  admitSync,
  consumeSync,
  decideSync,
  pendingSync,
  pollSync,
  releaseSyncRead,
  revokeSync,
  writeSyncResult,
  SyncOperationError,
  SYNC_SQL,
  syncQuery,
} from "./sync-grants.js";

const database = syncDatabase();
const { admin, api, jobs, consumer, writer } = database;
beforeAll(() => database.start());
beforeEach(async () => {
  await database.reset();
  await database.verify();
});
afterAll(() => database.stop());

it("binds admission, decision, poll and result parameters through separate real roles", async () => {
  const request = await database.request();
  expect(await pendingSync(api)).toMatchObject({
    id: request.request_id,
    sync_name: request.sync_name,
    rows: 10,
    bytes: 1000,
    ordinal: request.ordinal,
  });
  const decision = {
    ...database.decision(request.request_id),
    fields: ["customer_id'); select pg_sleep(30); --"],
  };
  const id = await decideSync(api, decision);
  expect(id).toBeTypeOf("string");
  if (id === null) throw new Error("Expected a grant");
  const grant = await pollSync(consumer, request.request_id);
  expect(grant).toMatchObject({
    id,
    request_id: request.request_id,
    fields: decision.fields,
    principal: decision.principal,
    manifest_digest: decision.manifest_digest,
    origin: decision.origin,
  });
  expect(await pendingSync(api)).toBeNull();
  const deadline = await consumeSync(consumer, id);
  expect(deadline).toEqual(
    (
      await admin.query<{ deadline: Date }>(
        "select deadline from sync_authorization_request where id=$1",
        [request.request_id],
      )
    ).rows[0]?.deadline,
  );
  await releaseSyncRead(consumer, id);
  await writeSyncResult(writer, {
    grant_id: id,
    outcome: "ok",
    acknowledged_rows: 7,
    attempted_bytes: 1000,
    elapsed_ms: 42,
  });
  expect(
    (
      await admin.query(
        "select principal_id,request_id,rows,bytes::int,duration_ms,status from audit_event where sync_grant_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([
    {
      principal_id: decision.principal,
      request_id: request.request_id,
      rows: 7,
      bytes: 1000,
      duration_ms: 42,
      status: "ok",
    },
  ]);
});

it("returns no grant for a denied decision and audits the denial once", async () => {
  const request = await database.request();
  expect(
    await decideSync(api, {
      ...database.decision(request.request_id),
      allowed: false,
    }),
  ).toBeNull();
  expect(await pollSync(consumer, request.request_id)).toBeNull();
  expect(
    (
      await admin.query(
        "select action,decision from audit_event where request_id=$1",
        [request.request_id],
      )
    ).rows,
  ).toEqual([{ action: "sync_decision", decision: "deny" }]);
});

it("rolls decision and grant back when the actual audit insert fails", async () => {
  const request = await database.request();
  await admin.query(
    "alter table audit_event add constraint sync_test_decision_failure check(action!='sync_decision') not valid",
  );
  try {
    await expect(
      decideSync(api, database.decision(request.request_id)),
    ).rejects.toMatchObject({
      code: "sync.unavailable",
      message: "Sync operation unavailable",
    });
  } finally {
    await admin.query(
      "alter table audit_event drop constraint sync_test_decision_failure",
    );
  }
  expect(
    (
      await admin.query(
        "select count(*)::int as count from sync_grant where request_id=$1",
        [request.request_id],
      )
    ).rows,
  ).toEqual([{ count: 0 }]);
  expect(
    (
      await admin.query(
        "select count(*)::int as count from audit_event where request_id=$1",
        [request.request_id],
      )
    ).rows,
  ).toEqual([{ count: 0 }]);
  expect(
    await decideSync(api, database.decision(request.request_id)),
  ).toBeTypeOf("string");
});

it("rolls the audit back when grant insertion fails and preserves the pending request", async () => {
  const request = await database.request();
  await admin.query(
    "alter table sync_grant add constraint sync_test_grant_failure check(principal!='sync_customers') not valid",
  );
  try {
    await expect(
      decideSync(api, database.decision(request.request_id)),
    ).rejects.toMatchObject({ code: "sync.unavailable" });
    expect(
      (
        await admin.query(
          "select count(*)::int as count from audit_event where request_id=$1",
          [request.request_id],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
    expect(await pendingSync(api)).toMatchObject({ id: request.request_id });
  } finally {
    await admin.query(
      "alter table sync_grant drop constraint sync_test_grant_failure",
    );
  }
});

it("reports uncertainty after a client timeout or result parsing failure without a cause", async () => {
  const lines: string[] = [];
  const logger = createLogger("error", (line) => lines.push(line));
  const bounded = deadlinedPool(roleUrl("api_rw"), 5000, 50);
  await admin.query("begin");
  try {
    await admin.query(
      "lock table sync_authorization_request in access exclusive mode",
    );
    await expect(pendingSync(bounded, { logger })).rejects.toMatchObject({
      code: "sync.uncertain",
    });
  } finally {
    await admin.query("rollback");
    await bounded.end();
  }
  const { id } = await database.grant();
  await expect(
    syncQuery(api, SYNC_SQL.revoke, [id], z.never(), { logger }),
  ).rejects.toMatchObject({ code: "sync.uncertain" });
  expect(
    (
      await admin.query(
        "select revoked_at is not null as revoked from sync_grant where id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ revoked: true }]);
  expect(
    lines.map(
      (line) => z.object({ code: z.string() }).parse(JSON.parse(line)).code,
    ),
  ).toEqual(["client_failure", "result_parse_failed"]);
  expect(new SyncOperationError("sync.uncertain")).not.toHaveProperty("cause");
});

it("reports uncertainty when the connection is lost during an actual SQL operation", async () => {
  const lines: string[] = [];
  const logger = createLogger("error", (line) => lines.push(line));
  const bounded = deadlinedPool(roleUrl("api_rw"));
  bounded.on("error", () => {
    logger.error("Test socket failed", { code: "socket_failure" });
  });
  const result = await bounded.query<{ pid: number }>(
    "select pg_backend_pid() as pid",
  );
  const pid = result.rows[0]?.pid;
  await admin.query("begin");
  try {
    await admin.query(
      "lock table sync_authorization_request in access exclusive mode",
    );
    const refusal = expect(
      pendingSync(bounded, { logger }),
    ).rejects.toMatchObject({ code: "sync.uncertain" });
    let blocked = false;
    for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
      const state = await admin.query<{ blocked: boolean }>(
        "select cardinality(pg_blocking_pids($1))>0 as blocked",
        [pid],
      );
      blocked = state.rows[0]?.blocked === true;
      if (!blocked) await setImmediate();
    }
    expect(blocked).toBe(true);
    await admin.query("select pg_terminate_backend($1)", [pid]);
    await refusal;
    expect(lines.some((line) => line.includes('"code":"57P01"'))).toBe(true);
  } finally {
    await admin.query("rollback");
    await bounded.end();
  }
});

it("maps database constraints without exposing SQL, values or hidden existence", async () => {
  const { id, request } = await database.grant();
  for (const pool of [jobs, writer])
    for (const request_id of [request.request_id, randomUUID()])
      await expect(
        decideSync(pool, database.decision(request_id)),
      ).rejects.toMatchObject({
        code: "sync.unavailable",
        message: "Sync operation unavailable",
      });
  for (const grant_id of [id, randomUUID()])
    await expect(consumeSync(jobs, grant_id)).rejects.toMatchObject({
      code: "sync.unavailable",
      message: "Sync operation unavailable",
    });
  await consumeSync(consumer, id);
  await expect(consumeSync(consumer, id)).rejects.toMatchObject({
    code: "sync.unavailable",
  });
  const result = {
    grant_id: id,
    outcome: "ok" as const,
    acknowledged_rows: 11,
    attempted_bytes: 1000,
    elapsed_ms: 1,
  };
  await expect(writeSyncResult(writer, result)).rejects.toMatchObject({
    code: "sync.invalid",
  });
  await expect(
    writeSyncResult(api, { ...result, acknowledged_rows: 1 }),
  ).rejects.toMatchObject({ code: "sync.unavailable" });
  await writeSyncResult(writer, { ...result, acknowledged_rows: 1 });
  await expect(
    writeSyncResult(writer, { ...result, acknowledged_rows: 1 }),
  ).rejects.toMatchObject({ code: "sync.unavailable" });
  expect(await pollSync(consumer, randomUUID())).toBeNull();
  expect(await pollSync(consumer, request.request_id)).toBeNull();
});

it("allows exactly one racing consumption and leaves the pool usable", async () => {
  const { id } = await database.grant();
  consumer.options.max = 2;
  try {
    const results = await Promise.allSettled([
      consumeSync(consumer, id),
      consumeSync(consumer, id),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status).toBe("rejected");
    expect(rejected?.reason).toBeInstanceOf(SyncOperationError);
    if (rejected?.reason instanceof SyncOperationError)
      expect(["sync.unavailable", "sync.busy"]).toContain(rejected.reason.code);
    expect(
      (
        await admin.query(
          "select consumed_at is not null as consumed from sync_grant where id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ consumed: true }]);
  } finally {
    consumer.options.max = 1;
  }
  expect((await consumer.query("select 1 as ready")).rows).toEqual([
    { ready: 1 },
  ]);
});

it("translates quota refusal after the database checks the selected counts", async () => {
  const request = await database.request();
  const id = await decideSync(api, {
    ...database.decision(request.request_id),
    quotas: { max_rows: 1 },
  });
  if (id === null) throw new Error("Expected a grant");
  await expect(consumeSync(consumer, id)).rejects.toMatchObject({
    code: "sync.quota_exceeded",
  });
  expect(
    (await admin.query("select consumed_at from sync_grant where id=$1", [id]))
      .rows,
  ).toEqual([{ consumed_at: null }]);
});

it("uses bounded SQL admission metadata and the database's absolute deadline", async () => {
  const request = await database.request();
  const measured = await admin.query(
    "select extract(epoch from deadline-admitted_at)::int as seconds, octet_length(sync_name)+octet_length(definition_digest)+128 as metadata_bytes from sync_authorization_request where id=$1",
    [request.request_id],
  );
  expect(measured.rows).toEqual([{ seconds: 2, metadata_bytes: 201 }]);
  await admin.query(
    "update sync_authorization_request set admitted_at=statement_timestamp()-interval '3 seconds',deadline=statement_timestamp()-interval '1 second' where id=$1",
    [request.request_id],
  );
  await expect(
    decideSync(api, database.decision(request.request_id)),
  ).rejects.toMatchObject({ code: "sync.unavailable" });
  await admin.query(
    "update sync_admission set last_admitted_at=clock_timestamp()-interval '1 second'",
  );
  await expect(
    admitSync(jobs, {
      ...request,
      request_id: randomUUID(),
      sync_name: "x".repeat(16385),
    }),
  ).rejects.toMatchObject({ code: "sync.invalid" });
  expect(
    (
      await admin.query(
        "select count(*)::int as count from sync_authorization_request",
      )
    ).rows,
  ).toEqual([{ count: 1 }]);
});

it("refuses operations on a full bounded pool without leaving waiters", async () => {
  const lines: string[] = [];
  const logger = createLogger("error", (line) => lines.push(line));
  const held = await api.connect();
  try {
    await expect(pendingSync(api, { logger })).rejects.toMatchObject({
      code: "sync.unavailable",
    });
    expect(lines).toHaveLength(1);
    expect(api.waitingCount).toBe(0);
  } finally {
    held.release();
  }
  expect(await pendingSync(api)).toBeNull();
});

it("cancels an actual blocked SQL operation and reuses the pool after refusal", async () => {
  const bounded = deadlinedPool(roleUrl("api_rw"), 100, 1000);
  expect(bounded.maxWaiting).toBe(Infinity);
  const lines: string[] = [];
  const logger = createLogger("error", (line) => lines.push(line));
  try {
    await admin.query("begin");
    try {
      expect((await bounded.query("show statement_timeout")).rows).toEqual([
        { statement_timeout: "100ms" },
      ]);
      await admin.query(
        "lock table sync_authorization_request in access exclusive mode",
      );
      await expect(pendingSync(bounded, { logger })).rejects.toMatchObject({
        code: "sync.unavailable",
      });
      expect(
        lines.map(
          (line) => z.object({ code: z.string() }).parse(JSON.parse(line)).code,
        ),
      ).toEqual(["57014"]);
    } finally {
      await admin.query("rollback");
    }
    expect(await pendingSync(bounded)).toBeNull();
  } finally {
    await bounded.end();
  }
  expect(await pendingSync(api)).toBeNull();
});

it("bounds and aborts admission retries, then revokes after the pool connection is released", async () => {
  const { id, request } = await database.grant();
  const held = await api.connect();
  const lines: string[] = [];
  const logger = createLogger("error", (line) => lines.push(line));
  let released = false;
  try {
    await expect(
      revokeSync(api, id, { retryDeadlineMs: -1, logger }),
    ).rejects.toMatchObject({ code: "sync.unavailable" });
    expect(lines).toHaveLength(1);
    lines.length = 0;
    await expect(
      revokeSync(api, id, { retryDeadlineMs: 150, logger }),
    ).rejects.toMatchObject({ code: "sync.unavailable" });
    expect(lines).toHaveLength(2);
    lines.length = 0;
    await expect(
      revokeSync(api, id, { signal: AbortSignal.timeout(50), logger }),
    ).rejects.toMatchObject({ code: "sync.unavailable" });
    expect(lines).toHaveLength(1);
    expect(await pollSync(consumer, request.request_id)).toMatchObject({ id });
    const completion = Promise.allSettled([revokeSync(api, id)]);
    held.release();
    released = true;
    expect(await completion).toMatchObject([{ status: "fulfilled" }]);
    const revoked = await admin.query(
      "select revoked_at is not null as revoked from sync_grant where id=$1",
      [id],
    );
    expect(revoked.rows).toEqual([{ revoked: true }]);
  } finally {
    if (!released) held.release();
  }
});

it("commits read reservation, release and send consumption before recording a bounded result", async () => {
  const read = await database.grant("read");
  await consumeSync(consumer, read.id);
  await releaseSyncRead(consumer, read.id);
  const send = await database.grant("send");
  await consumeSync(consumer, send.id);
  await writeSyncResult(writer, {
    grant_id: send.id,
    outcome: "ambiguous",
    acknowledged_rows: 0,
    attempted_bytes: 1000,
    elapsed_ms: 500,
  });
  expect(
    (
      await admin.query(
        "select attempted_requests,attempted_bytes from sync_quota where invocation_run_id=$1",
        [send.request.invocation_run_id],
      )
    ).rows,
  ).toEqual([{ attempted_requests: 1, attempted_bytes: 1000 }]);
  expect(
    (
      await admin.query(
        "select status from audit_event where sync_grant_id=$1",
        [send.id],
      )
    ).rows,
  ).toEqual([{ status: "ambiguous" }]);
});

it("revokes through the API operation and refuses further consumption", async () => {
  const { id } = await database.grant();
  await expect(revokeSync(jobs, id)).rejects.toMatchObject({
    code: "sync.unavailable",
  });
  await revokeSync(api, id);
  await expect(consumeSync(consumer, id)).rejects.toMatchObject({
    code: "sync.unavailable",
  });
  expect(
    (
      await admin.query(
        "select git_sha from sync_verification where is_current",
      )
    ).rows,
  ).toEqual([{ git_sha: binding.git_sha }]);
});
