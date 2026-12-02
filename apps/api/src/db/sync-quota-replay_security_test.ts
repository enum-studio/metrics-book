import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { syncDatabase } from "../../test/sync-database.js";
import { consumeSync, decideSync } from "./sync-grants.js";

const database = syncDatabase();
const { admin, api, jobs, consumer } = database;
beforeAll(() => database.start());
beforeEach(async () => {
  await database.reset();
  await database.verify();
});
afterAll(() => database.stop());

async function readGrant() {
  const request = await database.request("read");
  const id = await decideSync(api, {
    ...database.decision(request.request_id),
    quotas: { min_interval_seconds: 900 },
  });
  if (id === null) throw new Error("Expected a read grant");
  return { id, request };
}

it("refuses at 890 seconds, refuses replay, and admits at 901 seconds", async () => {
  const first = await readGrant();
  await consumeSync(consumer, first.id);
  await jobs.query(
    "update run set status='failed',finished_at=now() where id=$1",
    [first.request.invocation_run_id],
  );
  await database.nextInvocation();
  const retry = await readGrant();
  for (let attempt = 0; attempt < 2; attempt++) {
    await admin.query(
      "update sync_quota set started_at=clock_timestamp()-interval '890 seconds',deadline=clock_timestamp()-interval '590 seconds' where invocation_run_id=$1",
      [first.request.invocation_run_id],
    );
    await expect(consumeSync(consumer, retry.id)).rejects.toMatchObject({
      code: "sync.quota_exceeded",
    });
    expect(
      (
        await admin.query("select consumed_at from sync_grant where id=$1", [
          retry.id,
        ])
      ).rows,
    ).toEqual([{ consumed_at: null }]);
    expect(
      (await admin.query("select count(*)::int as count from sync_quota")).rows,
    ).toEqual([{ count: 1 }]);
  }
  await admin.query(
    "update sync_quota set started_at=clock_timestamp()-interval '901 seconds',deadline=clock_timestamp()-interval '601 seconds' where invocation_run_id=$1",
    [first.request.invocation_run_id],
  );
  await expect(consumeSync(consumer, retry.id)).resolves.toBeInstanceOf(Date);
  expect(
    (await admin.query("select count(*)::int as count from sync_quota")).rows,
  ).toEqual([{ count: 2 }]);
  await expect(consumeSync(consumer, retry.id)).rejects.toMatchObject({
    code: "sync.unavailable",
  });
});
