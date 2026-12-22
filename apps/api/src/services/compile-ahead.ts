import { ANFRA_PROCESSES } from "../semantic/anfra-process-count.js";
import type { SemanticEngine } from "../semantic/engine.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import {
  DAY_TURN_MS,
  compileDigest,
  compiledHere,
  compiledSqlDay,
  compiledSqlHorizon,
  type CompileDigests,
  compiledSqlKey,
  hasCalendarBound,
  hasIntradayBound,
  nextUtcDayOf,
  utcDayOf,
  type KeptSql,
  type SharedCompile,
} from "./compiled-sql.js";
import { PAGE_READ_ANFRA_LANES } from "./page-read-lanes.js";

// Compiles governed queries' SQL before a reader asks for it, so a cold read
// finds it kept (docs/specs/2026-12-02-compile-each-query-once.md, "Compiled
// ahead"): at boot, what readers asked for under another definition,
// compiler or day; before 00:00 UTC, the next day's SQL for every request
// keyed by its day. It compiles only: it reads no row, holds no decision or
// mask, and keeps SQL exactly as a run keeps it. Every reader still proves
// the kept SQL before anfra runs it, and anfra must stream the same SQL.

/** A request as a reader sends it to be compiled: no row rule joined. */
export type AheadRequest = {
  dataset: string;
  aql: string;
  input: QueryTransforms | undefined;
  /** When readers last asked for it; what it keeps is no newer. */
  usedAt?: Date;
};

/** Requests compiled ahead in one pass for each anfra process. */
export const AHEAD_PER_PROCESS = 200;
/** And at most this many in one pass, however many processes there are. */
export const AHEAD_MAX = 2_000;
/** How long before 00:00 UTC the next day's SQL starts compiling. */
export const AHEAD_OF_MIDNIGHT_MS = 15 * 60_000;
/** How often a compile waiting for live readers to clear looks again. */
export const AHEAD_BUSY_RETRY_MS = 100;

/** The requests a pass compiles at most, with `processes` anfra processes. */
export function aheadBudget(processes: number): number {
  const count =
    Number.isFinite(processes) && processes >= 1 ? Math.floor(processes) : 1;
  return Math.min(AHEAD_MAX, AHEAD_PER_PROCESS * count);
}

/**
 * How many anfra processes the pool spreads a pass's compiles over: the
 * addresses it resolves at ANFRA_URL's host (anfra-processes.ts), or
 * ANFRA_PROCESSES when it resolves none.
 */
export async function aheadProcesses(engine: {
  processes?(): Promise<readonly string[]>;
}): Promise<number> {
  const resolved = (await engine.processes?.().catch(() => undefined))?.length;
  return resolved !== undefined && resolved >= 1 ? resolved : ANFRA_PROCESSES;
}

/**
 * How many compiles one pass sends to anfra at once: one per process, never
 * more than one page read's gate (PAGE_READ_ANFRA_LANES), so a pass weighs on
 * anfra as one reader does. A compile names no process: the pool sends each
 * to the least busy one. With `spare`, one process stays free of them where
 * there is more than one, so a reader who comes mid-pass is sent there.
 */
export const aheadLanes = (processes: number, spare = false): number =>
  Math.max(
    1,
    Math.min(
      (Math.floor(processes) || 1) - (spare ? 1 : 0),
      PAGE_READ_ANFRA_LANES,
    ),
  );

/**
 * The instant a day's SQL is compiled at ahead of the day: DAY_TURN_MS past
 * its midnight, inside the day and clear of its boundary. Readers read the
 * day's key from 00:00:00; a compile from any time of one UTC day gives the
 * same SQL (compile-once-probe.test.ts, case c).
 */
export const dayReference = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + DAY_TURN_MS).toISOString();

/** What the compile ahead reads of the process's anfra admission. */
export type AheadAdmission = {
  slots: number;
  state: () => { freeUnits: number; waiting: number };
};

/**
 * Resolves once no reader's query waits for anfra and at least half its
 * slots are free, or once `stop` says so; at once without an admission.
 */
export async function readersIdle(
  admission: AheadAdmission | undefined,
  stop: () => boolean = () => false,
  retryMs: number = AHEAD_BUSY_RETRY_MS,
): Promise<void> {
  if (admission === undefined) return;
  while (!stop()) {
    const { freeUnits, waiting } = admission.state();
    if (waiting === 0 && freeUnits * 2 >= admission.slots) return;
    await new Promise((resolve) => setTimeout(resolve, retryMs).unref());
  }
}

export type AheadReport = {
  /** Requests the pass was given. */
  asked: number;
  /** Requests whose SQL was kept already. */
  present: number;
  /** Requests compiled and kept. */
  kept: number;
  /** Requests compiled whose SQL a run would not keep, or anfra refused. */
  skipped: number;
  /** Next-day requests whose SQL at the day's start differed from the SQL kept for now. */
  moved: number;
  stopped: boolean;
  ms: number;
};

export type AheadDeps = {
  engine: Pick<SemanticEngine, "compile"> & {
    /** anfra's processes (anfra-processes.ts); one when absent. */
    processes?(): Promise<readonly string[]>;
  };
  catalog: CompileDigests & {
    fixedCalendarSource?: boolean;
    textField?(field: string): boolean;
  };
  /** The SQL kept for a key, memory first. */
  get(key: string): KeptSql | undefined | Promise<KeptSql | undefined>;
  /** Keeps a compile, for this process and the others. */
  keep(key: string, sql: KeptSql, shared: SharedCompile): Promise<void>;
  /**
   * The anfra admission readers' queries wait in. A compile starts only
   * while no query waits there and at least half its slots are free, so a
   * reader waits behind at most the compiles already running.
   */
  admission?: AheadAdmission;
  /** Leaves one anfra process free of the pass's compiles, for readers. */
  spareProcess?: boolean;
  now?: () => number;
  /** Stops the pass between compiles. */
  stop?: () => boolean;
  /** Told after each request whether anfra compiled for it. */
  each?: (compiled: boolean) => void;
  busyRetryMs?: number;
};

/**
 * Compiles `requests` for the day they will be read on: "today" as a run
 * would now, "tomorrow" as anfra compiles them from the next UTC day's start,
 * for SQL keyed by its day only. Side by side, one compile per anfra process
 * (`spareProcess` leaves one out), in the order given (the most recently used
 * first). Never throws for a request: one anfra refuses is compiled by its
 * next reader, who gets the refusal.
 */
export async function compileAhead(
  deps: AheadDeps,
  requests: readonly AheadRequest[],
  target: "today" | "tomorrow",
): Promise<AheadReport> {
  const now = deps.now ?? Date.now;
  const started = now();
  const report: AheadReport = {
    asked: requests.length,
    present: 0,
    kept: 0,
    skipped: 0,
    moved: 0,
    stopped: false,
    ms: 0,
  };
  if (deps.catalog.semanticSourceDigest === undefined) {
    report.skipped = requests.length;
    return report;
  }
  const digestOf = (request: AheadRequest): string =>
    compileDigest(deps.catalog, request.dataset) ?? "";
  const stop = deps.stop ?? (() => false);
  const retry = deps.busyRetryMs ?? AHEAD_BUSY_RETRY_MS;
  const readersFirst = () => readersIdle(deps.admission, stop, retry);
  const today = utcDayOf(started);
  const tomorrow = nextUtcDayOf(started);
  const compile = async (request: AheadRequest, referenceTime?: string) =>
    compiledHere(
      await deps.engine.compile({
        dataset: request.dataset,
        aql: request.aql,
        input: request.input,
        ...(referenceTime !== undefined && { referenceTime }),
      }),
    );
  const shared = (request: AheadRequest, utcDay: string): SharedCompile => ({
    dataset: request.dataset,
    aql: request.aql,
    input: request.input,
    semanticSourceDigest: digestOf(request),
    utcDay,
    ...(request.usedAt !== undefined && { usedAt: request.usedAt }),
  });

  // Each answers whether anfra compiled for the request.
  const forToday = async (request: AheadRequest): Promise<boolean> => {
    const horizon = compiledSqlHorizon(
      deps.catalog,
      request.aql,
      request.input,
    );
    const day = compiledSqlDay(horizon, now());
    const key = compiledSqlKey(
      { ...request, semanticSourceDigest: digestOf(request) },
      day,
    );
    if ((await deps.get(key)) !== undefined) {
      report.present += 1;
      return false;
    }
    const kept = await compile(request);
    const { sql } = kept;
    // Kept as a run keeps it (query.ts): no timestamp bounds, and fixed
    // page dates, dates of this UTC day only, or no date literal at all. A
    // compile that crossed midnight is not kept.
    if (
      !hasIntradayBound(sql) &&
      (horizon.anyDay ||
        (day !== undefined && day === utcDayOf(now())) ||
        !hasCalendarBound(sql))
    ) {
      await deps.keep(key, kept, shared(request, day ?? today));
      report.kept += 1;
    } else report.skipped += 1;
    return true;
  };

  const forTomorrow = async (request: AheadRequest): Promise<boolean> => {
    const horizon = compiledSqlHorizon(
      deps.catalog,
      request.aql,
      request.input,
    );
    // SQL that holds on every day, or that fits neither horizon, has no
    // next day's key.
    if (horizon.anyDay || !horizon.oneDay) {
      report.skipped += 1;
      return false;
    }
    const base = { ...request, semanticSourceDigest: digestOf(request) };
    const next = compiledSqlKey(base, tomorrow);
    if ((await deps.get(next)) !== undefined) {
      report.present += 1;
      return false;
    }
    // The day's start must compile the SQL kept for now: the reference time
    // moves only the day, never anything else in the SQL. Otherwise the next
    // day's SQL is left to its first reader.
    let current = (await deps.get(compiledSqlKey(base, today)))?.sql;
    if (current === undefined) {
      current = (await compile(request)).sql;
      if (utcDayOf(now()) !== today) {
        report.skipped += 1;
        return true;
      }
    }
    if ((await compile(request, dayReference(today))).sql !== current) {
      report.moved += 1;
      return true;
    }
    const ahead = await compile(request, dayReference(tomorrow));
    if (hasIntradayBound(ahead.sql)) {
      report.skipped += 1;
      return true;
    }
    await deps.keep(next, ahead, shared(request, tomorrow));
    report.kept += 1;
    return true;
  };

  const one = target === "today" ? forToday : forTomorrow;
  const lanes = aheadLanes(
    await aheadProcesses(deps.engine),
    deps.spareProcess === true,
  );
  let at = 0;
  const worker = async () => {
    for (;;) {
      await readersFirst();
      if (stop()) {
        report.stopped = true;
        return;
      }
      const request = requests[at++];
      if (request === undefined) return;
      let compiled = true;
      try {
        compiled = await one(request);
      } catch {
        // A refused or failed compile is left: its first reader compiles it,
        // and the next boot or midnight pass tries it again.
        compiled = false;
        report.skipped += 1;
      }
      deps.each?.(compiled);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.max(1, Math.min(lanes, requests.length)) },
      worker,
    ),
  );
  report.ms = now() - started;
  return report;
}

/**
 * When the compile ahead of the next UTC day starts after `at`: at
 * AHEAD_OF_MIDNIGHT_MS before 00:00 UTC, or now when `at` is already inside
 * that window and more than DAY_TURN_MS before midnight.
 */
export function aheadOfMidnightAt(at: number): number {
  const midnight = Date.parse(`${nextUtcDayOf(at)}T00:00:00.000Z`);
  const start = midnight - AHEAD_OF_MIDNIGHT_MS;
  if (at < start) return start;
  if (at < midnight - DAY_TURN_MS) return at;
  return start + 24 * 60 * 60_000;
}
