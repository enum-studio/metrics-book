import { expect, it, onTestFinished, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import {
  databasePool,
  deadlinedPool,
  IDLE_CONNECTION_MS,
  keepOpen,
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

// The first read after a start, or after a quiet spell past the idle time,
// finds its floor of connections already signed in.
it("opens a floor of connections now and keeps them past the idle time", async () => {
  const pool = deadlinedPool(roleUrl("audit_writer"));
  onTestFinished(() => pool.end());
  onTestFinished(() => {
    vi.useRealTimers();
  });

  await keepOpen(pool, 3);
  expect([pool.totalCount, pool.idleCount]).toEqual([3, 3]);
  // A burst opens more; the idle time closes what is above the floor only.
  const burst = await Promise.all(
    Array.from({ length: 5 }, () => pool.connect()),
  );
  expect(pool.totalCount).toBe(5);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  for (const client of burst) client.release();
  vi.advanceTimersByTime(IDLE_CONNECTION_MS * 3);
  expect([pool.totalCount, pool.idleCount]).toEqual([3, 3]);
});

it("never keeps more open than the pool may hold", async () => {
  const pool = databasePool({
    connectionString: roleUrl("audit_writer"),
    max: 2,
  });
  onTestFinished(() => pool.end());
  await keepOpen(pool, 3);
  expect([pool.options.min, pool.totalCount]).toEqual([2, 2]);
});

it("gives back every connection it opened when one fails", async () => {
  const pool = deadlinedPool(roleUrl("audit_writer"));
  onTestFinished(() => pool.end());
  const connect = pool.connect.bind(pool);
  let calls = 0;
  // The second of three sign-ins fails; the other two must go back.
  pool.connect = (() => {
    calls++;
    return calls === 2 ? Promise.reject(new Error("refused")) : connect();
  }) as typeof pool.connect;
  await expect(keepOpen(pool, 3)).rejects.toThrow("refused");
  expect([pool.totalCount, pool.idleCount]).toEqual([2, 2]);
});
