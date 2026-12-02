import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { syncDatabase } from "../../test/sync-database.js";
import { consumeSync } from "./sync-grants.js";

const database = syncDatabase();
const { admin, jobs, consumer } = database;
beforeAll(() => database.start());
beforeEach(async () => {
  await database.reset();
  await database.verify();
});
afterAll(() => database.stop());

function observe(name: string) {
  return jobs.query("select * from public.sync_quota_observation($1)", [name]);
}

it("exposes only bounded quota observations while refusing table reads", async () => {
  const { id } = await database.grant("read");
  await consumeSync(consumer, id);
  const result = await observe("customers");
  expect(result.fields.map((field) => field.name)).toEqual([
    "last_started_at",
    "window_attempts",
    "window_bytes",
  ]);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({
    window_attempts: 1,
    window_bytes: "1000",
  });
  expect(result.rows[0]).toHaveProperty("last_started_at", expect.any(Date));
  await expect(jobs.query("select * from sync_quota")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(jobs.query("select * from sync_grant")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(
    jobs.query("select * from sync_authorization_request"),
  ).rejects.toMatchObject({ code: "42501" });
  expect(
    (
      await admin.query(
        "select pg_get_userbyid(proowner) as owner,prosecdef,provolatile,proconfig from pg_proc where oid='public.sync_quota_observation(text)'::regprocedure",
      )
    ).rows,
  ).toEqual([
    {
      owner: "sync_owner",
      prosecdef: true,
      provolatile: "s",
      proconfig: ["search_path=pg_catalog, pg_temp"],
    },
  ]);
});

it("isolates syncs and uses admission's rolling window without forgetting latest admission", async () => {
  const empty = await observe("other_sync");
  const { id } = await database.grant("read");
  await consumeSync(consumer, id);
  expect((await observe("other_sync")).rows).toEqual(empty.rows);
  await admin.query("update sync_quota set attempted_bytes=2000");
  expect((await observe("customers")).rows[0]).toMatchObject({
    window_attempts: 1,
    window_bytes: "2000",
  });
  await admin.query(
    "update sync_quota set started_at=statement_timestamp()-interval '24 hours',deadline=statement_timestamp()-interval '24 hours'+interval '300 seconds'",
  );
  const outside = await observe("customers");
  expect(outside.rows).toHaveLength(1);
  expect(outside.rows[0]).toMatchObject({
    window_attempts: 0,
    window_bytes: "0",
  });
  expect(outside.rows[0]).toHaveProperty("last_started_at", expect.any(Date));
  expect(empty.rows).toEqual([
    { last_started_at: null, window_attempts: 0, window_bytes: "0" },
  ]);
});
