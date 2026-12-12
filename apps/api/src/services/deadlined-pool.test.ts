import { expect, it, onTestFinished, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import {
  databasePool,
  deadlinedPool,
  IDLE_CONNECTION_MS,
} from "./deadlined-pool.js";

// The audit pool is on every data request's path: a reader's next page after
// a pause must reuse its connection, not sign in again.
it("keeps an idle connection for a reader's next page, then closes it", async () => {
  const pool = deadlinedPool(roleUrl("audit_writer"));
  onTestFinished(() => pool.end());
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const first = await pool.connect();
  await first.query("select 1");
  // The idle timer starts when the connection is released.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  first.release();
  // pg's own default closed it after ten seconds.
  vi.advanceTimersByTime(60_000);
  expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
  vi.useRealTimers();

  const again = await pool.connect();
  expect(again).toBe(first);
  await again.query("select 1");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  again.release();
  vi.advanceTimersByTime(IDLE_CONNECTION_MS - 1);
  expect(pool.totalCount).toBe(1);
  vi.advanceTimersByTime(1);
  expect(pool.totalCount).toBe(0);
});

it("lets a pool set its own idle time", () => {
  const pool = databasePool({
    connectionString: roleUrl("audit_writer"),
    idleTimeoutMillis: 1_000,
  });
  onTestFinished(() => pool.end());
  expect(pool.options.idleTimeoutMillis).toBe(1_000);
});
