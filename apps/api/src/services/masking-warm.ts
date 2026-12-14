import { setImmediate as yieldToRequests } from "node:timers/promises";
import { planFunctionOffList, planNames } from "../semantic/masked-plan.js";
import type { QueryService } from "./query.js";

/** The channel a write to the tag catalog or the runs in force notifies (0129). */
export const CATALOG_CHANGE_CHANNEL = "catalog_change";
/** How often the keeper reads again without a notice: a missed one's net. */
export const TAG_KEEPER_SAFETY_MS = 60_000;

/** The one connection the keeper listens on, held until it stops. */
export type TagKeeperListener = {
  query(sql: string): Promise<unknown>;
  on(event: "notification", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "notification", listener: () => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
  release(broken?: boolean): void;
};

/**
 * Keeps the tag catalogs masking reads loaded, so a reader's first query in
 * a fresh process, or after a catalog sync or a publish, does not read one
 * whole (about 30 ms a dataset on a catalog of 7,000 nodes, against 0.5 ms
 * kept). It listens on CATALOG_CHANGE_CHANNEL first, then reads the catalogs
 * of `first`, the datasets readers used most recently, so no change commits
 * unseen between the two. Each notice reads the catalogs the cache keeps
 * again, under the runs then in force; notices that arrive during a read
 * make one more read. Every TAG_KEEPER_SAFETY_MS it reads them again anyway,
 * and listens again if its connection was lost.
 *
 * Each read goes through the same cache and snapshot rules as a reader's and
 * decides nothing about any reader: every query still checks the change
 * mark, and masking, Cerbos and the plan proofs still run on it. A failure is
 * reported; readers read the catalogs themselves meanwhile.
 *
 * After each read but the first, the datasets' definitions are read from
 * anfra too where a catalog sync made the kept ones old. Nothing waits for
 * that: anfra may be slow or down, and the tag catalogs need only Postgres.
 */
export function keepTagCatalogsWarm(
  service: Pick<QueryService, "warmTagCatalogs" | "warmDefinitions">,
  first: readonly string[],
  options: {
    listener: () => Promise<TagKeeperListener>;
    failed: (error: unknown) => void;
    safetyMs?: number;
  },
): { ready: Promise<void>; stop(): Promise<void> } {
  let stopped = false;
  let listener: TagKeeperListener | undefined;
  let reading: Promise<void> | undefined;
  let again = false;
  const report = (error: unknown) => {
    try {
      options.failed(error);
    } catch {
      // A report that fails must not stop the keeper or the process.
    }
  };
  // Set by a notice or stop() while a read or a connect awaits, which the
  // awaiting code cannot see by narrowing.
  const pending = () => again && !stopped;
  const halted = () => stopped;
  // One pass at a time; a change during it makes one more.
  let defining = false;
  let defineAgain = false;
  const define = async () => {
    if (defining) {
      defineAgain = true;
      return;
    }
    defining = true;
    try {
      do {
        defineAgain = false;
        await service.warmDefinitions?.();
      } while (redefine());
    } catch (error) {
      report(error);
    } finally {
      defining = false;
    }
  };
  const redefine = () => defineAgain && !stopped;
  // One read at a time; a notice during a read makes one more read after it.
  const read = (datasets?: readonly string[]): Promise<void> => {
    if (stopped) return reading ?? Promise.resolve();
    if (reading) {
      again = true;
      return reading;
    }
    reading = (async () => {
      let next = datasets;
      do {
        again = false;
        try {
          await service.warmTagCatalogs?.(next);
        } catch (error) {
          report(error);
        }
        if (next === undefined && !halted()) void define();
        next = undefined;
      } while (pending());
    })().finally(() => {
      reading = undefined;
    });
    return reading;
  };
  const notice = () => {
    void read();
  };
  const drop = (broken: boolean) => {
    const client = listener;
    listener = undefined;
    if (!client) return;
    client.removeListener("notification", notice);
    client.removeListener("error", lost);
    client.release(broken);
  };
  function lost(error: Error) {
    drop(true);
    report(error);
  }
  // One attempt at a time, which stop() waits for. Whoever holds the client
  // releases it: drop() once it is the listener, the attempt itself before.
  let listening: Promise<void> | undefined;
  const attempt = async () => {
    if (listener || stopped) return;
    let client: TagKeeperListener;
    try {
      client = await options.listener();
    } catch (error) {
      report(error);
      return;
    }
    // stop() may have come while the connection opened.
    if (halted()) {
      client.release();
      return;
    }
    client.on("notification", notice);
    client.on("error", lost);
    listener = client;
    try {
      await client.query("listen catalog_change");
    } catch (error) {
      // A lost connection may have dropped it already, with its own report.
      if (listener === client) {
        drop(true);
        report(error);
      }
    }
  };
  const listen = (): Promise<void> =>
    (listening ??= attempt().finally(() => {
      listening = undefined;
    }));
  const timer = setInterval(() => {
    void listen().then(() => read());
  }, options.safetyMs ?? TAG_KEEPER_SAFETY_MS);
  timer.unref();
  const ready = listen().then(() => read(first));
  return {
    ready,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await ready;
      await listening;
      await reading;
      const client = listener;
      if (!client) return;
      let broken = true;
      try {
        await client.query("unlisten catalog_change");
        broken = false;
      } catch {
        // Released as broken: the pool closes it.
      } finally {
        drop(broken);
      }
    },
  };
}

/**
 * The longest the api waits to listen for what it reads ahead: the plans it
 * parses and the definitions anfra shows. On a project of 28 marts both take
 * about 0.4 s.
 */
export const AHEAD_OF_LISTENING_MS = 2_000;

/**
 * Waits until `work` has settled, or `ms` have passed: what is left goes on
 * after the api listens, so a slow or stopped anfra never keeps it from
 * starting. Whether all of it was done in time.
 */
export async function aheadOfListening(
  work: readonly Promise<unknown>[],
  ms = AHEAD_OF_LISTENING_MS,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, ms);
  });
  const done = Promise.allSettled(work).then(() => true);
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** How many of today's kept plans the api parses and proves ahead. */
export const PROOF_WARM_PLANS = 200;

/**
 * Parses and walks today's kept compiled SQL, the most recently used first,
 * as a reader's first query would: the plan's names and its function check
 * fill the per-SQL parse cache, so a fresh api's first reads of those plans
 * find them parsed (about 2-6 ms of a cold page's mask time, and the proofs'
 * own cold cost). The api waits for it before it listens, for a while
 * (aheadOfListening): parsing beside the first readers held up their sign-in,
 * rate limit and Postgres calls for about 0.5 s. It reads one plan at a time
 * and gives the event loop back between plans, so what is left over then
 * holds no request for longer than one plan.
 * It decides nothing: every query still proves its own plan. How many it read.
 */
export function warmPlanProofs(
  sql: readonly string[],
  plans = PROOF_WARM_PLANS,
): { done: Promise<number>; stop(): Promise<void> } {
  // Its own copy of what it reads, so the caller's list is not kept.
  const ahead = [...new Set(sql)].slice(0, plans);
  let stopped = false;
  const halted = () => stopped;
  const done = (async () => {
    let read = 0;
    for (const plan of ahead.splice(0)) {
      await yieldToRequests();
      if (halted()) break;
      // A plan a proof refuses is refused again on its reader's query.
      await planNames(plan).catch(() => undefined);
      await planFunctionOffList(plan).catch(() => undefined);
      read += 1;
    }
    return read;
  })();
  return {
    done,
    async stop() {
      stopped = true;
      await done;
    },
  };
}
