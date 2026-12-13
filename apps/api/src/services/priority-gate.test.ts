import {
  PAGE_READ_RESULT_WRITERS,
  resultWriterSlots,
} from "./page-read-lanes.js";
import { describe, expect, it } from "vitest";
import { inOrder, inPool, priorityGate } from "./priority-gate.js";

/** A call the test settles by hand, recording when it started. */
function held(started: number[], rank: number) {
  // A call that has not started yet has nothing to settle.
  let settle: (fail?: boolean) => void = () => undefined;
  const call = () =>
    new Promise<number>((resolve, reject) => {
      started.push(rank);
      settle = (fail) => {
        if (fail) reject(new Error(`call ${String(rank)} failed`));
        else resolve(rank);
      };
    });
  return {
    call,
    settle: (fail?: boolean) => {
      settle(fail);
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("priorityGate", () => {
  it("runs at most its size at once and admits the lowest rank first", async () => {
    const gate = priorityGate(2);
    const started: number[] = [];
    const calls = [5, 0, 7, 3, 1].map((rank) => ({
      rank,
      ...held(started, rank),
    }));
    const answers = calls.map(({ rank, call }) => gate(rank)(call));
    await tick();
    // The first two to arrive start; the rest wait, whatever their rank.
    expect(started).toEqual([5, 0]);

    calls[0]?.settle();
    await tick();
    // Of 7, 3 and 1, rank 1 is nearest the top of the page.
    expect(started).toEqual([5, 0, 1]);

    calls[1]?.settle();
    await tick();
    expect(started).toEqual([5, 0, 1, 3]);

    for (const each of calls) each.settle();
    await tick();
    expect(started).toEqual([5, 0, 1, 3, 7]);
    for (const each of calls) each.settle();
    await expect(Promise.all(answers)).resolves.toEqual([5, 0, 7, 3, 1]);
  });

  it("frees a place when a call fails", async () => {
    const gate = priorityGate(1);
    const started: number[] = [];
    const first = held(started, 0);
    const second = held(started, 1);
    const failed = gate(0)(first.call);
    const next = gate(1)(second.call);
    await tick();
    expect(started).toEqual([0]);

    first.settle(true);
    await expect(failed).rejects.toThrow("call 0 failed");
    await tick();
    expect(started).toEqual([0, 1]);
    second.settle();
    await expect(next).resolves.toBe(1);
  });
});

describe("priorityGate abort", () => {
  it("drops a waiter whose read aborts and keeps the place for the next", async () => {
    const gate = priorityGate(1);
    const started: number[] = [];
    const first = held(started, 0);
    const third = held(started, 2);
    const stop = new AbortController();
    const running = gate(0)(first.call);
    const aborted = gate(1, stop.signal)(() => Promise.resolve(1));
    const next = gate(2)(third.call);
    await tick();
    stop.abort(new Error("read stopped"));
    await expect(aborted).rejects.toThrow("read stopped");

    first.settle();
    await expect(running).resolves.toBe(0);
    await tick();
    // The aborted waiter never ran and took no place.
    expect(started).toEqual([0, 2]);
    third.settle();
    await expect(next).resolves.toBe(2);
    await expect(
      gate(3, stop.signal)(() => Promise.resolve(3)),
    ).rejects.toThrow("read stopped");
  });

  it("drops a waiter whose own deadline passes while its read goes on", async () => {
    const gate = priorityGate(1);
    const started: number[] = [];
    const first = held(started, 0);
    const read = new AbortController();
    const due = new AbortController();
    const running = gate(0, read.signal)(first.call);
    const late = gate(1, read.signal)(() => Promise.resolve(1), due.signal);
    await tick();
    due.abort(new Error("query deadline"));
    await expect(late).rejects.toThrow("query deadline");
    expect(read.signal.aborted).toBe(false);
    first.settle();
    await expect(running).resolves.toBe(0);
    expect(started).toEqual([0]);
  });
});

describe("inPool", () => {
  it("runs the first item on the first lanes, then widens to every lane", async () => {
    const started: number[] = [];
    const items = [0, 1, 2, 3, 4, 5].map((rank) => held(started, rank));
    const pool = inPool(
      items.map(({ call }) => async () => {
        await call();
      }),
      4,
      2,
    );
    await tick();
    expect(started).toEqual([0, 1]);

    // A later item settling frees its lane only: the page stays narrow.
    items[1]?.settle();
    await tick();
    expect(started).toEqual([0, 1, 2]);

    // The first item failing still settles it, and the pool widens.
    items[0]?.settle(true);
    await tick();
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);

    for (const each of items) each.settle();
    await expect(pool).rejects.toThrow("call 0 failed");
  });
});

describe("inOrder", () => {
  it("answers each value in order once all have settled", async () => {
    const [one, two] = inOrder<[number, string]>(
      await Promise.allSettled([Promise.resolve(1), Promise.resolve("b")]),
    );
    expect([one, two]).toEqual([1, "b"]);
  });

  it("throws the first failure in order, not the first to settle, after all settle", async () => {
    let lateDone = false;
    const late = new Promise<void>((resolve) =>
      setTimeout(() => {
        lateDone = true;
        resolve();
      }, 10),
    );
    const outcomes = await Promise.allSettled([
      new Promise((_, reject) =>
        setTimeout(() => {
          reject(new Error("first"));
        }, 5),
      ),
      Promise.reject(new Error("second")),
      late,
    ]);
    expect(lateDone).toBe(true);
    expect(() => inOrder(outcomes)).toThrow("first");
  });
});

describe("a page read's result writer slots", () => {
  it("lets at most three writers hold a slot, hands a freed slot to the longest waiter, and drops an aborted wait", async () => {
    const slots = resultWriterSlots();
    const never = new AbortController().signal;
    const held = await Promise.all([1, 2, 3].map(() => slots.acquire(never)));
    expect(PAGE_READ_RESULT_WRITERS).toBe(3);
    const gaveUp = new AbortController();
    const abandoned = slots.acquire(gaveUp.signal);
    const order: string[] = [];
    const later = slots.acquire(never).then((free) => {
      order.push("later");
      return free;
    });
    gaveUp.abort(new Error("stopped"));
    await expect(abandoned).rejects.toThrow("stopped");
    await Promise.resolve();
    expect(order).toEqual([]);
    held[0]?.();
    // Releasing twice frees one slot, not two.
    held[0]?.();
    const free = await later;
    expect(order).toEqual(["later"]);
    let fourth = false;
    const waiting = slots.acquire(never).then((release) => {
      fourth = true;
      return release;
    });
    await Promise.resolve();
    expect(fourth).toBe(false);
    free();
    (await waiting)();
    held[1]?.();
    held[2]?.();
  });
});
