import { AsyncLocalStorage } from "node:async_hooks";
import { statfs } from "node:fs/promises";
import type { BetterAuthRateLimitStorage } from "@better-auth/core";
import type { Principal } from "../access/principal.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import { demoRefusal } from "./anonymous-refusals.js";
export { demoRefusal, demoResultTooLarge } from "./anonymous-refusals.js";
import { createWindowCounter } from "./window-counter.js";

const request = new AsyncLocalStorage<{
  limits: AnonymousLimits;
  address: string;
  /** The query the admission already paid for, shared by every lane of the request. */
  account: { credit: boolean };
  querying: boolean;
  exporting: boolean;
  /** The admission slot; `held` once a streamed answer takes over releasing it. */
  slot: { held: boolean; release: () => void };
}>();
export function hasAnonymousAdmission(): boolean {
  return request.getStore() !== undefined;
}
export function createAnonymousLimits(
  settings = ANONYMOUS_LIMITS,
  readDisk: (
    path: string,
  ) => Promise<{ bavail: number; blocks: number }> = statfs,
  diskPath = "/",
) {
  const entries = createWindowCounter(settings.entries);
  let active = 0;
  const slotsPerAddress = settings.slotsPerAddress;
  if (!(slotsPerAddress >= 1 && slotsPerAddress < settings.concurrent))
    throw new Error("slotsPerAddress must leave another address a slot");
  const holding = new Map<string, number>();
  const held = (address: string) => holding.get(address) ?? 0;
  const hold = (address: string) => holding.set(address, held(address) + 1);
  let reading = 0;
  const readers = new Map<string, { count: number }>();
  // `address` marks a priority waiter; `owner` is every waiter's address.
  const waiting = new Map<
    () => void,
    { address: string | undefined; owner: string; displace: () => void }
  >();
  let freeRatio = 0;
  let sampledAt = Date.now();
  let failure = 0;
  let sampling = false;
  function expireSample() {
    if (
      freeRatio !== 0 &&
      Date.now() - sampledAt > 2 * settings.diskIntervalMs
    ) {
      freeRatio = 0;
      failure += 1;
    }
  }
  const sampleDisk = async () => {
    if (sampling) return;
    sampling = true;
    const generation = failure;
    const started = Date.now();
    try {
      // Root protects the shared VM disk only on single disk deployments.
      const disk = await readDisk(diskPath);
      const ratio = disk.bavail / disk.blocks;
      if (disk.blocks <= 0 || !(ratio >= 0 && ratio <= 1))
        throw new Error("Invalid disk sample");
      if (generation === failure) {
        freeRatio = ratio;
        sampledAt = started;
      }
    } catch {
      freeRatio = 0;
      failure += 1;
    } finally {
      sampling = false;
    }
  };
  // Start closed so filesystem stalls cannot block startup or admission.
  const ready = Promise.resolve();
  void sampleDisk();
  const timer = setInterval(() => {
    expireSample();
    void sampleDisk();
  }, settings.diskIntervalMs);
  timer.unref();
  const count = (
    key: string,
    maximum: number,
    consume = true,
    windowMs = settings.windowMs,
  ) => entries.count(key, maximum, windowMs, consume);
  const retry = (key: string) =>
    Math.max(
      1,
      Math.ceil(
        ((entries.get(key)?.at ?? Date.now()) +
          settings.windowMs -
          Date.now()) /
          1000,
      ),
    );
  const take = (
    address: string,
    kind: "requests" | "assets" | "queries" | "csv",
    maximum = settings[kind],
    what = `anonymous ${kind}`,
  ) => {
    if (!count(`${kind}:${address}`, maximum))
      throw demoRefusal(
        "demo_rate_limited",
        maximum + 1,
        `At most ${String(maximum)} ${what} per address in ${String(settings.windowMs / 1000)} seconds; IPv6 shares a /64.`,
        retry(`${kind}:${address}`),
      );
  };
  // Quiet means few requests in the last window, not since the address's own
  // window last reset: a steady flood address must not look new each minute.
  const recent = (address: string) =>
    entries.recent(`requests:${address}`, settings.windowMs);
  const waitingLimit = (address: string) =>
    recent(address) <= settings.quietRequests &&
    ![...waiting.values()].some((waiter) => waiter.address === address)
      ? settings.waiting
      : settings.waiting - settings.reservedWaiting;
  // Only queued priority requests can give way. Equal scores retain their
  // place; among equally busy candidates replace the newest, preserving FIFO.
  function replacement(address: string) {
    if (waitingLimit(address) !== settings.waiting) return undefined;
    let busiest = recent(address);
    let candidate: (() => void) | undefined;
    for (const waiter of waiting.values()) {
      if (waiter.address === undefined) continue;
      const score = recent(waiter.address);
      if (score > busiest || (candidate !== undefined && score === busiest)) {
        busiest = score;
        candidate = waiter.displace;
      }
    }
    return candidate;
  }
  async function acquire(address: string, signal: AbortSignal) {
    if (signal.aborted)
      throw demoRefusal(
        "demo_busy",
        waiting.size,
        "The request ended while waiting.",
      );
    if (active < settings.concurrent && held(address) < slotsPerAddress) {
      active++;
      hold(address);
    } else {
      const limit = waitingLimit(address);
      if (waiting.size >= limit) {
        const displace = replacement(address);
        if (displace === undefined)
          throw demoRefusal(
            "demo_busy",
            waiting.size,
            `At most ${String(settings.waiting)} requests wait.`,
          );
        displace();
      }
      const started = performance.now();
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timeout);
          waiting.delete(admit);
          signal.removeEventListener("abort", cancel);
        };
        const cancel = () => {
          cleanup();
          reject(
            demoRefusal(
              "demo_busy",
              waiting.size,
              "The request ended while waiting.",
            ),
          );
        };
        const admit = () => {
          cleanup();
          resolve();
        };
        const displace = () => {
          const size = waiting.size;
          cleanup();
          reject(
            demoRefusal(
              "demo_busy",
              size,
              `At most ${String(settings.waiting)} requests wait.`,
            ),
          );
        };
        const timeout = setTimeout(() => {
          cleanup();
          reject(
            demoRefusal(
              "demo_busy",
              settings.waitMs,
              `Anonymous admission waits at most ${String(settings.waitMs)} ms.`,
            ),
          );
        }, settings.waitMs);
        waiting.set(admit, {
          address: limit === settings.waiting ? address : undefined,
          owner: address,
          displace,
        });
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      });
      if (performance.now() - started >= settings.waitMs) {
        release(address);
        throw demoRefusal(
          "demo_busy",
          settings.waitMs,
          "The admission deadline expired.",
        );
      }
    }
    return () => {
      release(address);
    };
  }
  // Hands the slot to the next waiter whose address holds fewer than its
  // share. A waiter at its share stays queued: its own address holds a slot,
  // and that slot's release reconsiders it.
  function release(owner: string) {
    const count = held(owner) - 1;
    if (count > 0) holding.set(owner, count);
    else holding.delete(owner);
    let next: { admit: () => void; owner: string } | undefined;
    let first: typeof next;
    let quietest = Infinity;
    for (const [admit, waiter] of waiting) {
      if (held(waiter.owner) >= slotsPerAddress) continue;
      first ??= { admit, owner: waiter.owner };
      if (waiter.address === undefined) continue;
      const score = recent(waiter.address);
      if (score < quietest) {
        quietest = score;
        next = { admit, owner: waiter.owner };
      }
    }
    next ??= first;
    if (next === undefined) active--;
    else {
      hold(next.owner);
      next.admit();
    }
  }
  const limits = {
    pageReads: Math.min(settings.bodiesPerAddress, settings.concurrent),
    ready,
    take,
    credentialAttempt(address: string) {
      const key = `credential:${address}`;
      take(
        key,
        "requests",
        Math.min(settings.requests, ANONYMOUS_LIMITS.requests),
        "credential attempts",
      );
      const entry = entries.get(`requests:${key}`);
      if (entry === undefined) throw new Error("No credential attempt counter");
      return () => {
        entry.count--;
      };
    },
    checkFailures(address: string) {
      if (!count(`failures:${address}`, settings.failures, false))
        throw demoRefusal(
          "demo_auth_limited",
          settings.failures,
          `At most ${String(settings.failures)} credential failures per address per minute.`,
          retry(`failures:${address}`),
        );
    },
    failed(address: string) {
      count(`failures:${address}`, settings.failures);
    },
    storage: {
      consume: (key, { max, window }) =>
        Promise.resolve({
          allowed: count(`auth:${key}`, max, true, window * 1000),
          retryAfter: 60,
        }),
    } satisfies BetterAuthRateLimitStorage,
    /** Whether a request waits for admission now. */
    someoneWaits() {
      return waiting.size > 0;
    },
    /**
     * Takes one more admission slot for `address` only if it is free now:
     * under the server and address caps, with nobody waiting. Never waits.
     */
    tryHold(address: string): (() => void) | undefined {
      if (
        waiting.size > 0 ||
        active >= settings.concurrent ||
        held(address) >= slotsPerAddress
      )
        return undefined;
      active++;
      hold(address);
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        release(address);
      };
    },
    checkCapacity(address: string) {
      if (
        (active >= settings.concurrent || held(address) >= slotsPerAddress) &&
        waiting.size >= waitingLimit(address) &&
        replacement(address) === undefined
      )
        throw demoRefusal(
          "demo_busy",
          waiting.size,
          "Anonymous admission is full.",
        );
    },
    async readBody(address: string, work: () => Promise<void>) {
      const reader = readers.get(address) ?? { count: 0 };
      if (
        reading >= settings.bodies ||
        reader.count >= settings.bodiesPerAddress
      )
        throw demoRefusal(
          "demo_busy",
          reading,
          `At most ${String(settings.bodies)} anonymous bodies are read together, ${String(settings.bodiesPerAddress)} per address.`,
        );
      reading++;
      reader.count++;
      readers.set(address, reader);
      try {
        await work();
      } finally {
        reading--;
        if (--reader.count === 0) readers.delete(address);
      }
    },
    async run<T>(
      address: string,
      query: boolean,
      signal: AbortSignal,
      work: () => Promise<T>,
    ): Promise<T> {
      await ready;
      expireSample();
      if (!(freeRatio >= settings.minimumFreeRatio))
        throw demoRefusal(
          "demo_disk_low",
          freeRatio,
          `Free disk must be at least ${String(Math.round(settings.minimumFreeRatio * 100))}%.`,
        );
      const acquired = await acquire(address, signal);
      let open = true;
      const done = () => {
        if (!open) return;
        open = false;
        acquired();
      };
      const context = {
        limits,
        address,
        account: { credit: query },
        querying: false,
        exporting: false,
        slot: { held: false, release: done },
      };
      try {
        // Admission can hand over a slot before this continuation runs. Return
        // that slot if cancellation arrived in between, without starting work.
        if (signal.aborted)
          throw demoRefusal(
            "demo_busy",
            waiting.size,
            "The request ended while waiting.",
          );
        const result = await request.run(context, work);
        // A streamed answer holds the slot until its stream closes.
        if (!context.slot.held) done();
        return result;
      } catch (error) {
        done();
        throw error;
      }
    },
    close() {
      clearInterval(timer);
    },
  };
  return limits;
}
export type AnonymousLimits = ReturnType<typeof createAnonymousLimits>;

/**
 * Keeps this request's admission slot after its handler returns, for an answer
 * that streams. The slot comes back when the returned function first runs,
 * which the caller does once its stream has closed: after its last line, on a
 * client abort or on a failure. Later calls do nothing. Take it only once
 * nothing before the stream can fail; a request that fails after it would
 * keep its slot. Outside anonymous admission it holds nothing.
 */
export function holdAnonymousAdmission(): () => void {
  const context = request.getStore();
  if (context === undefined) return () => {};
  context.slot.held = true;
  return context.slot.release;
}

export function enterAnonymousQuery(): () => void {
  const context = request.getStore();
  if (context === undefined) return () => {};
  // Concurrent MCP batch items must not multiply one request's admission.
  if (context.querying)
    throw demoRefusal(
      "demo_busy",
      2,
      "One anonymous query runs per request; split concurrent MCP batch queries.",
    );
  if (context.account.credit) context.account.credit = false;
  else context.limits.take(context.address, "queries");
  context.querying = true;
  return () => {
    context.querying = false;
  };
}

/** One page export may use the request's work slot across sequential reads. */
export function enterAnonymousPageExport(): () => void {
  const context = request.getStore();
  if (context === undefined) return () => {};
  if (context.exporting)
    throw demoRefusal(
      "demo_busy",
      2,
      "One anonymous page export runs per request.",
    );
  if (context.account.credit) context.account.credit = false;
  else context.limits.take(context.address, "queries");
  context.exporting = true;
  return () => {
    context.exporting = false;
  };
}

/**
 * Runs one read's queries on as many lanes as admission allows. A signed-in
 * caller's all start at once. An anonymous request runs on its own slot plus
 * each slot its address may still take right now, under the same server and
 * address caps and only while nobody waits; it never waits for one. Each lane
 * runs one query at a time under the one-query rule, and every query takes its
 * token as before. A signed-in caller's read waits for every query to settle
 * before it answers or fails. An extra lane takes no more work once a request waits for
 * admission, and returns its slot when its last query has settled. An
 * anonymous caller outside admission runs one query at a time.
 */
export async function anonymousLanes<T>(
  principal: Principal,
  work: (() => Promise<T>)[],
): Promise<T[]> {
  const context = request.getStore();
  if (context === undefined) {
    if (principal.kind !== "anonymous") {
      // Every query settles before the read answers or fails, so none
      // outlives a failed read.
      const settled = await Promise.allSettled(work.map((run) => run()));
      const values: T[] = [];
      for (const outcome of settled) {
        if (outcome.status === "rejected") throw outcome.reason;
        values.push(outcome.value);
      }
      return values;
    }
    const done: T[] = [];
    for (const run of work) done.push(await run());
    return done;
  }
  const releases: (() => void)[] = [];
  while (releases.length + 1 < work.length) {
    const release = context.limits.tryHold(context.address);
    if (release === undefined) break;
    releases.push(release);
  }
  const results: T[] = [];
  let next = 0;
  let failed = false;
  const lane = async (extra: boolean) => {
    while (!failed && next < work.length) {
      // A waiting request gets an extra lane's slot after its current query.
      if (extra && context.limits.someoneWaits()) return;
      const index = next++;
      const run = work[index];
      if (run === undefined) return;
      try {
        results[index] = await run();
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const settled = await Promise.allSettled([
    lane(false),
    ...releases.map((release) =>
      request
        .run({ ...context, querying: false, exporting: false }, () =>
          lane(true),
        )
        .finally(release),
    ),
  ]);
  for (const outcome of settled)
    if (outcome.status === "rejected") throw outcome.reason;
  return results;
}
