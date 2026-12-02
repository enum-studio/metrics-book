import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import pg from "pg";
import { superuserUrl } from "../../test/database.js";
import { syncDatabase } from "../../test/sync-database.js";

const database = syncDatabase();
const { admin } = database;
const consumer = new pg.Client({ connectionString: superuserUrl() });
const writer = new pg.Client({ connectionString: superuserUrl() });
beforeAll(async () => {
  await Promise.all(
    [admin, consumer, writer].map((client) => client.connect()),
  );
  await consumer.query("set role sync_grant_consumer");
  await writer.query("set role sync_result_writer");
});
beforeEach(async () => {
  await database.reset();
  await database.verify();
});
afterAll(async () => {
  try {
    await Promise.all([consumer.end(), writer.end()]);
  } finally {
    await database.stop();
  }
});

it.each([
  { outcome: "refused", rows: 0, bytes: 0, accepted: true },
  { outcome: "refused", rows: 0, bytes: 1000, accepted: true },
  { outcome: "refused", rows: 0, bytes: 1, accepted: false },
  { outcome: "refused", rows: 0, bytes: 999, accepted: false },
  { outcome: "refused", rows: 1, bytes: 0, accepted: false },
  { outcome: "ok", rows: 0, bytes: 0, accepted: false },
  { outcome: "failed", rows: 0, bytes: 0, accepted: false },
  { outcome: "ambiguous", rows: 0, bytes: 0, accepted: false },
])(
  "bounds direct $outcome results with $rows rows and $bytes bytes",
  async ({ outcome, rows, bytes, accepted }) => {
    const read = await database.grant("read");
    await consumer.query("select sync_consume($1)", [read.id]);
    await consumer.query("select sync_release_read($1)", [read.id]);
    const send = await database.grant("send");
    await consumer.query("select sync_consume($1)", [send.id]);
    const result = writer.query("select sync_result($1,$2,$3,$4,$5)", [
      send.id,
      outcome,
      rows,
      bytes,
      1,
    ]);
    if (accepted) {
      await result;
    } else {
      await expect(result).rejects.toMatchObject({
        code: "23514",
        constraint: "sync_result_bounds_check",
      });
    }
    expect(
      (
        await admin.query(
          "select status,rows,bytes::int from audit_event where sync_grant_id=$1",
          [send.id],
        )
      ).rows,
    ).toEqual(accepted ? [{ status: "refused", rows: 0, bytes }] : []);
    expect(
      (
        await admin.query(
          "select attempted_requests,attempted_bytes from sync_quota where invocation_run_id=$1",
          [send.request.invocation_run_id],
        )
      ).rows,
    ).toEqual([{ attempted_requests: 1, attempted_bytes: 1000 }]);
  },
);
