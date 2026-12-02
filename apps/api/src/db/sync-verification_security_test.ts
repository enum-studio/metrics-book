import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { binding, syncDatabase } from "../../test/sync-database.js";
import { consumeSync, decideSync, pollSync } from "./sync-grants.js";
import { verifySync } from "./sync-verification.js";
import { revokeSync } from "./sync-grants.js";
import { setTimeout } from "node:timers/promises";
import { createLogger } from "../log.js";
import { z } from "zod";
import { syncQuery, SYNC_SQL } from "./sync-grants.js";

const database = syncDatabase();
const { admin, api, jobs, consumer, writer } = database;
beforeAll(() => database.start());
beforeEach(() => database.reset());
afterAll(() => database.stop());

it("publishes evidence and its audit atomically using bound verifier parameters", async () => {
  const input = {
    ...binding,
    branch: "feature/customers",
    valid: true,
    lifetime_seconds: 120,
  };
  const id = await verifySync(api, input);
  expect(
    (
      await admin.query(
        "select repository,branch,git_sha,definition_digest,ownership_digest,is_current,extract(epoch from expires_at-verified_at)::int as seconds from sync_verification where id=$1",
        [id],
      )
    ).rows,
  ).toEqual([
    { ...binding, branch: input.branch, is_current: true, seconds: 120 },
  ]);
  expect(
    (
      await admin.query(
        "select action,decision from audit_event where id=(select audit_id from sync_verification where id=$1)",
        [id],
      )
    ).rows,
  ).toEqual([{ action: "sync_verification", decision: "allow" }]);
});

it("refuses forged evidence through every worker's actual login", async () => {
  const lines: string[] = [];
  const logger = createLogger("error", (line) => lines.push(line));
  for (const pool of [jobs, consumer, writer])
    await expect(
      verifySync(pool, { ...binding, valid: true, lifetime_seconds: 300 }),
    ).rejects.toMatchObject({
      code: "sync.unavailable",
      message: "Sync operation unavailable",
    });
  expect(
    (await admin.query("select count(*)::int as count from sync_verification"))
      .rows,
  ).toEqual([{ count: 0 }]);
  await expect(
    verifySync(
      api,
      {
        ...binding,
        repository: "x'); select pg_sleep(30); --",
        valid: true,
        lifetime_seconds: 300,
      },
      { logger },
    ),
  ).rejects.toMatchObject({ code: "sync.invalid" });
  expect(
    (await admin.query("select count(*)::int as count from sync_verification"))
      .rows,
  ).toEqual([{ count: 0 }]);
  expect(
    z
      .object({ code: z.string(), constraint: z.string(), routine: z.string() })
      .parse(JSON.parse(lines[0] ?? "null")),
  ).toMatchObject({
    code: "23514",
    constraint: "sync_verification_binding_check",
    routine: "ExecConstraints",
  });
  expect(lines.join()).not.toContain("pg_sleep");
  expect(lines.join()).not.toContain('"detail"');
});

it("keeps the old evidence and grant when verification audit insertion fails", async () => {
  const old = await database.verify();
  const { id } = await database.grant();
  await admin.query(
    "alter table audit_event add constraint sync_test_verification_failure check(action!='sync_verification') not valid",
  );
  try {
    await expect(database.verify(false)).rejects.toMatchObject({
      code: "sync.unavailable",
    });
  } finally {
    await admin.query(
      "alter table audit_event drop constraint sync_test_verification_failure",
    );
  }
  expect(
    (await admin.query("select id from sync_verification where is_current"))
      .rows,
  ).toEqual([{ id: old }]);
  expect(
    (await admin.query("select revoked_at from sync_grant where id=$1", [id]))
      .rows,
  ).toEqual([{ revoked_at: null }]);
  await consumeSync(consumer, id);
});

it.each(["expiry", "failure", "sha"])(
  "refuses issuance and consumption after evidence %s",
  async (change) => {
    await database.verify();
    const { id, request } = await database.grant();
    if (change === "expiry")
      await admin.query(
        "update sync_verification set verified_at=statement_timestamp()-interval '301 seconds',expires_at=statement_timestamp()-interval '1 second'",
      );
    else if (change === "failure") await database.verify(false);
    else
      await verifySync(api, {
        ...binding,
        git_sha: "e".repeat(40),
        valid: true,
        lifetime_seconds: 300,
      });
    expect(await pollSync(consumer, request.request_id)).toBeNull();
    await expect(consumeSync(consumer, id)).rejects.toMatchObject({
      code: "sync.unavailable",
    });
    const next = await database.request();
    await expect(
      decideSync(api, database.decision(next.request_id)),
    ).rejects.toMatchObject({ code: "sync.unavailable" });
    if (change !== "expiry") {
      await database.verify();
      await expect(consumeSync(consumer, id)).rejects.toMatchObject({
        code: "sync.unavailable",
      });
    }
  },
);

it.each(["revoke", "evidence"])(
  "caps busy %s invalidation, then retries until another login releases its lock",
  async (operation) => {
    const evidence = await database.verify();
    const { id } = await database.grant();
    const holder = await jobs.connect();
    await holder.query(
      "select pg_advisory_lock(hashtextextended('metrics_book.sync',0))",
    );
    const invalidate = (retryDeadlineMs = 30_000) =>
      operation === "revoke"
        ? revokeSync(api, id, { retryDeadlineMs })
        : verifySync(
            api,
            { ...binding, valid: false, lifetime_seconds: 300 },
            { retryDeadlineMs },
          );
    try {
      const lines: string[] = [];
      await expect(
        syncQuery(consumer, SYNC_SQL.consume, [id], z.unknown(), {
          logger: createLogger("error", (line) => lines.push(line)),
        }),
      ).rejects.toMatchObject({ code: "sync.busy" });
      expect(lines).toHaveLength(1);
      await expect(invalidate(250)).rejects.toMatchObject({
        code: "sync.busy",
      });
      expect(
        (await admin.query("select id from sync_verification where is_current"))
          .rows,
      ).toEqual([{ id: evidence }]);
      expect(
        (
          await admin.query("select revoked_at from sync_grant where id=$1", [
            id,
          ])
        ).rows,
      ).toEqual([{ revoked_at: null }]);
      const completion = Promise.allSettled([invalidate()]);
      await setTimeout(500);
      await holder.query(
        "select pg_advisory_unlock(hashtextextended('metrics_book.sync',0))",
      );
      expect(await completion).toMatchObject([{ status: "fulfilled" }]);
      await expect(consumeSync(consumer, id)).rejects.toMatchObject({
        code: "sync.unavailable",
      });
      if (operation === "evidence")
        expect(
          (
            await admin.query(
              "select count(*)::int as count from sync_verification where is_current",
            )
          ).rows,
        ).toEqual([{ count: 0 }]);
    } finally {
      await holder.query("select pg_advisory_unlock_all()");
      holder.release();
    }
  },
);
