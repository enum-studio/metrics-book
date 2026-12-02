import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import {
  anonymousLanes,
  createAnonymousLimits,
  enterAnonymousQuery,
  type AnonymousLimits,
} from "./anonymous-limits.js";

/**
 * A read's lanes (anonymousLanes) take only admission slots that are free
 * now, under the unchanged server and address caps, and every query on them
 * still takes its token under the one-query rule.
 */
const open: AnonymousLimits[] = [];
afterEach(() => {
  for (const limits of open.splice(0)) limits.close();
});
async function limitsOf(settings: Partial<typeof ANONYMOUS_LIMITS> = {}) {
  const limits = createAnonymousLimits(
    { ...ANONYMOUS_LIMITS, ...settings },
    () => Promise.resolve({ bavail: 900, blocks: 1000 }),
  );
  open.push(limits);
  // The disk sample starts closed and opens on its first reading.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return limits;
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
/** Queries that each hold the one-query rule for a moment, counting how many run at once. */
function queries(count: number) {
  const seen = { running: 0, peak: 0, done: 0 };
  const work = Array.from({ length: count }, () => async () => {
    const leave = enterAnonymousQuery();
    seen.running += 1;
    seen.peak = Math.max(seen.peak, seen.running);
    try {
      await tick();
    } finally {
      seen.running -= 1;
      seen.done += 1;
      leave();
    }
  });
  return { seen, work };
}
/** Holds `count` admission slots for `address` until the returned function runs. */
function hold(limits: AnonymousLimits, address: string, count: number) {
  const done = Promise.withResolvers<undefined>();
  const held = Array.from({ length: count }, () =>
    limits.run(
      address,
      false,
      new AbortController().signal,
      () => done.promise,
    ),
  );
  return async () => {
    done.resolve(undefined);
    await Promise.all(held);
  };
}
const signal = () => new AbortController().signal;
const visitor = { kind: "anonymous" } as Principal;
const person = { kind: "person" } as Principal;

it("runs a read on its own slot and each free slot of its address, never past the address cap", async () => {
  const limits = await limitsOf();
  const { seen, work } = queries(7);
  await limits.run("192.0.2.1", true, signal(), () =>
    anonymousLanes(visitor, work),
  );
  expect(seen.done).toBe(7);
  expect(seen.peak).toBe(ANONYMOUS_LIMITS.slotsPerAddress);
  // Every slot came back: the address may hold its full share again.
  const release = hold(limits, "192.0.2.1", ANONYMOUS_LIMITS.slotsPerAddress);
  await tick();
  expect(limits.tryHold("192.0.2.1")).toBeUndefined();
  await release();
});

it("takes no slot past the server cap and leaves another address its slot", async () => {
  const limits = await limitsOf();
  const release = hold(limits, "192.0.2.2", ANONYMOUS_LIMITS.slotsPerAddress);
  await tick();
  const { seen, work } = queries(4);
  await limits.run("192.0.2.3", true, signal(), () =>
    anonymousLanes(visitor, work),
  );
  // The server's last slot was the request's own: its read runs one at a time.
  expect(seen.peak).toBe(1);
  expect(seen.done).toBe(4);
  await release();
});

it("takes no extra slot while another request waits for admission", async () => {
  const limits = await limitsOf({ concurrent: 5 });
  // The busy address holds its share and has a fourth request waiting.
  const release = hold(limits, "192.0.2.4", ANONYMOUS_LIMITS.slotsPerAddress);
  await tick();
  const waiter = limits.run("192.0.2.4", false, signal(), () =>
    Promise.resolve(),
  );
  await tick();
  const { seen, work } = queries(3);
  await limits.run("192.0.2.5", true, signal(), () =>
    anonymousLanes(visitor, work),
  );
  expect(seen.peak).toBe(1);
  await release();
  await waiter;
});

it("charges every query on every lane, the admission's credit once", async () => {
  const limits = await limitsOf({ queries: 3 });
  // The credit and three tokens: four queries fit the window.
  await limits.run("192.0.2.6", true, signal(), () =>
    anonymousLanes(visitor, queries(4).work),
  );
  await expect(
    limits.run("192.0.2.6", true, signal(), () =>
      anonymousLanes(visitor, queries(2).work),
    ),
  ).rejects.toMatchObject({ status: 429, code: "demo_rate_limited" });
});

it("keeps the one-query rule inside a lane", async () => {
  const limits = await limitsOf();
  await expect(
    limits.run("192.0.2.7", true, signal(), () =>
      anonymousLanes(visitor, [
        () => {
          const leave = enterAnonymousQuery();
          try {
            enterAnonymousQuery();
          } finally {
            leave();
          }
          return Promise.resolve();
        },
      ]),
    ),
  ).rejects.toMatchObject({ status: 429, code: "demo_busy" });
});

it("returns a failed read's slots only after its running queries settle", async () => {
  const limits = await limitsOf();
  let running = 0;
  const slow = async () => {
    const leave = enterAnonymousQuery();
    running += 1;
    await tick();
    running -= 1;
    leave();
  };
  const failing = () => {
    const leave = enterAnonymousQuery();
    leave();
    return Promise.reject(new Error("refused"));
  };
  const outcome = limits
    .run("192.0.2.8", true, signal(), () =>
      anonymousLanes(visitor, [slow, failing, slow, slow, slow]),
    )
    .catch((error: unknown) => ({ error, running }));
  expect(await outcome).toMatchObject({
    error: new Error("refused"),
    running: 0,
  });
  // Nothing past the failure started, and every slot came back: the address
  // takes its full share at once, and not one more.
  const held = Array.from({ length: ANONYMOUS_LIMITS.slotsPerAddress }, () =>
    limits.tryHold("192.0.2.8"),
  );
  expect(held.every((release) => release !== undefined)).toBe(true);
  expect(limits.tryHold("192.0.2.8")).toBeUndefined();
  for (const release of held) release?.();
});

it("ends an extra lane once another request waits, so the waiter gets its slot", async () => {
  // Another address holds the server's last free slot, so once the read
  // fills its address's share the next request must wait.
  const limits = await limitsOf();
  const release = hold(
    limits,
    "192.0.2.11",
    ANONYMOUS_LIMITS.concurrent - ANONYMOUS_LIMITS.slotsPerAddress,
  );
  await tick();
  const { seen, work } = queries(12);
  let doneWhenAdmitted = -1;
  const read = limits.run("192.0.2.9", true, signal(), () =>
    anonymousLanes(visitor, work),
  );
  await new Promise((resolve) => setTimeout(resolve, 1));
  expect(seen.running).toBe(ANONYMOUS_LIMITS.slotsPerAddress);
  const waiter = limits.run("192.0.2.10", false, signal(), () => {
    doneWhenAdmitted = seen.done;
    return Promise.resolve();
  });
  await read;
  await waiter;
  await release();
  expect(seen.done).toBe(12);
  // The extra lanes stopped after the queries they had started; the read
  // finished on its own slot.
  expect(doneWhenAdmitted).toBeGreaterThanOrEqual(0);
  expect(doneWhenAdmitted).toBeLessThanOrEqual(
    ANONYMOUS_LIMITS.slotsPerAddress,
  );
});

it("runs an anonymous read outside admission one query at a time", async () => {
  let running = 0;
  let peak = 0;
  await anonymousLanes(
    visitor,
    Array.from({ length: 4 }, () => async () => {
      running += 1;
      peak = Math.max(peak, running);
      await tick();
      running -= 1;
    }),
  );
  expect(peak).toBe(1);
});

it("lets every query of a signed-in caller's read settle before it fails", async () => {
  let running = 0;
  const outcome = anonymousLanes(person, [
    () => Promise.reject(new Error("refused")),
    async () => {
      running += 1;
      await tick();
      running -= 1;
    },
  ]).catch((error: unknown) => ({ error, running }));
  expect(await outcome).toEqual({ error: new Error("refused"), running: 0 });
});

it("is called by the goals and page read services alone", () => {
  const src = fileURLToPath(new URL("../", import.meta.url));
  const files = (readdirSync(src, { recursive: true }) as string[]).filter(
    (file) => file.endsWith(".ts") && !file.endsWith("_security_test.ts"),
  );
  const callers = files
    .filter((file) =>
      /\banonymousLanes\b/u.test(readFileSync(join(src, file), "utf8")),
    )
    .map((file) => relative(src, join(src, file)))
    .sort();
  expect(callers).toEqual([
    "http/anonymous-limits.ts",
    "services/goals.ts",
    "services/page-read.ts",
  ]);
});

it("runs a signed-in caller's queries all at once", async () => {
  let running = 0;
  let peak = 0;
  await anonymousLanes(
    person,
    Array.from({ length: 6 }, () => async () => {
      running += 1;
      peak = Math.max(peak, running);
      await tick();
      running -= 1;
    }),
  );
  expect(peak).toBe(6);
});
