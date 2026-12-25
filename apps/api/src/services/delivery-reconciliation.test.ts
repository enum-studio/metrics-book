import type pg from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeliveryReconciliation } from "./delivery-reconciliation.js";

// Only when each part runs is proved here; what it does to the database is in
// db/delivery-reconciliation_security_test.ts and action-sent_security_test.ts.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const ROUND = 10_000;
function reconciliation(keepEffects: () => Promise<void>) {
  const query = vi.fn(() => Promise.resolve({ rows: [] }));
  const failed = vi.fn();
  const made = createDeliveryReconciliation(
    { query } as unknown as pg.Pool,
    { project: "shop", digest: "a".repeat(64) },
    failed,
    keepEffects,
  );
  return { made, query, failed };
}

it("starts and goes on while the effects of old sends are still being kept", async () => {
  let kept: () => void = () => undefined;
  const keep = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        kept = resolve;
      }),
  );
  const { made, query } = reconciliation(keep);
  await made.start();
  expect(keep).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2 * ROUND);
  expect(query).toHaveBeenCalledTimes(3);
  // One page at a time: the next waits for the one before.
  expect(keep).toHaveBeenCalledOnce();
  kept();
  await vi.advanceTimersByTimeAsync(ROUND);
  expect(keep).toHaveBeenCalledTimes(2);

  let stopped = false;
  const stop = made.stop().then(() => {
    stopped = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toBe(false);
  kept();
  await stop;
});

it("starts though the effects cannot be kept, and says so", async () => {
  const { made, failed } = reconciliation(() =>
    Promise.reject(new Error("no database")),
  );
  await made.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(failed).toHaveBeenCalledOnce();
  await made.stop();
});
