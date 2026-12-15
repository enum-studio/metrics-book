import { afterEach, describe, expect, it, vi } from "vitest";
import { SlotWaitExpired, slots } from "./slots.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("slots", () => {
  it("lets at most the limit hold at once and serves the rest in order", async () => {
    const pool = slots(2, 1_000);
    const first = await pool.hold();
    const second = await pool.hold();
    const order: number[] = [];
    const third = pool.hold().then((release) => {
      order.push(3);
      return release;
    });
    const fourth = pool.hold().then((release) => {
      order.push(4);
      return release;
    });
    await Promise.resolve();
    expect([pool.held, pool.waiting]).toEqual([2, 2]);
    first();
    (await third)();
    second();
    (await fourth)();
    expect(order).toEqual([3, 4]);
    expect([pool.held, pool.waiting]).toEqual([0, 0]);
  });

  it("holds one owner to its own cap and serves another past its waiters", async () => {
    const pool = slots(3, 1_000, 2);
    const first = await pool.hold("a");
    const second = await pool.hold("a");
    const order: string[] = [];
    const waiter = (owner: string) =>
      pool.hold(owner).then((release) => {
        order.push(owner);
        return release;
      });
    const third = waiter("a");
    const other = await pool.hold("b");
    expect([pool.held, pool.waiting]).toEqual([3, 1]);
    const another = waiter("c");
    other();
    // The slot goes past a's waiter, whose owner is at its cap.
    (await another)();
    expect(order).toEqual(["c"]);
    first();
    (await third)();
    second();
    expect([pool.held, pool.waiting]).toEqual([0, 0]);
    expect(() => slots(3, 1, 0)).toThrow("at least 1");
  });

  it("counts only the first call of a release", async () => {
    const pool = slots(1, 1_000);
    const release = await pool.hold();
    release();
    release();
    expect(pool.held).toBe(0);
    const again = await pool.hold();
    const waiter = pool.hold();
    release();
    // The stale release freed nothing: the waiter still waits.
    expect([pool.held, pool.waiting]).toEqual([1, 1]);
    again();
    (await waiter)();
    expect(pool.held).toBe(0);
  });

  it("gives up after the wait and leaves the queue as it was", async () => {
    vi.useFakeTimers();
    const pool = slots(1, 500);
    const release = await pool.hold();
    const late = pool.hold();
    const expired = expect(late).rejects.toBeInstanceOf(SlotWaitExpired);
    await vi.advanceTimersByTimeAsync(500);
    await expired;
    expect([pool.held, pool.waiting]).toEqual([1, 0]);
    release();
    expect(pool.held).toBe(0);
  });

  it("refuses a limit that holds nobody and a wait that is not one", () => {
    expect(() => slots(0, 1)).toThrow("at least 1");
    expect(() => slots(1.5, 1)).toThrow("at least 1");
    expect(() => slots(1, Number.NaN)).toThrow("at least 0");
    expect(() => slots(1, -1)).toThrow("at least 0");
  });
});
