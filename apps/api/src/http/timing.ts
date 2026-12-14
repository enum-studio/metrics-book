import { AsyncLocalStorage } from "node:async_hooks";
import type { Context, MiddlewareHandler, Next } from "hono";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import type { QueryTimings } from "../semantic/types.js";
import type { QueryResultStore } from "../services/query-results-store.js";

// Where one request's time went (docs/decisions/request_timing.md). Each
// request gets one recorder, carried by AsyncLocalStorage so the services
// need no new argument; the dependencies main.ts builds (Cerbos, the audit
// log, anfra, the result store, the limiter, the catalog) record a span per
// call. A span is three numbers in typed arrays, so a request with hundreds
// of calls allocates nothing per span.

/**
 * The stages, most specific first. When stages overlap, an instant of the
 * request's wall time goes to the first one active then, so `critical_path`
 * adds up to the total: an instant where the warehouse runs is warehouse time
 * whatever else waits on it, and so on down the list.
 */
export const STAGES = [
  /** anfra's executing_query step: the SQL running in the warehouse. */
  "warehouse",
  /** anfra compiling AQL to SQL, as a step of a query or a compile call. */
  "compile",
  /** Cerbos decisions. */
  "cerbos",
  /**
   * Waiting for audit_event writes: a write the request waits on, and a
   * begun write from the moment the request waits for it to commit.
   */
  "audit",
  /** Writing or reading stored query results in Postgres. */
  "store",
  /** Masking and plan proofs: tag metadata, the masked-plan, row-plan and header checks. */
  "mask",
  /** Catalog and metadata reads: metrics, the tree, dataset attributes, shows. */
  "catalog",
  /** Rate-limit counters. */
  "rate_limit",
  /** Other statements on the app database, and waiting for a connection. */
  "db",
  /** The rest of an anfra call: connecting, transfer, parsing the answer. */
  "anfra",
  /** Deciding the page and planning its queries, catalog reads aside. */
  "page_plan",
  /** Resolving the caller's credential or session. */
  "auth",
  /** Turning answer lines into JSON text. */
  "serialize",
  /** Handing lines to the response stream, waiting on the client included. */
  "stream",
  /**
   * The app's own middleware, which every route passes through: each one's
   * work before and after the rest of the request, never the rest itself.
   */
  "middleware",
] as const;
export type Stage = (typeof STAGES)[number];
const INDEX = Object.fromEntries(STAGES.map((stage, at) => [stage, at])) as {
  [S in Stage]: number;
};

/**
 * Stages that can label one piece of work, nested in each other: anfra's
 * compile step inside its call, and an app database statement inside the
 * store, masking, catalog or rate-limit call that runs it. Within a kind the
 * most specific stage running is charged; other stages are a kind of their
 * own. Indexed by stage, valued by the index of the kind's first stage.
 */
const KIND = STAGES.map((stage, at) =>
  stage === "anfra"
    ? INDEX.compile
    : stage === "catalog" ||
        stage === "mask" ||
        stage === "rate_limit" ||
        stage === "db"
      ? INDEX.store
      : at,
);

// A request past this many spans keeps counting what it drops; Profit
// records about 250.
const MAX_SPANS = 8192;

export class RequestTiming {
  readonly origin = performance.now();
  private stage = new Uint8Array(256);
  private start = new Float64Array(256);
  private end = new Float64Array(256);
  private size = 0;
  dropped = 0;

  /** Keeps one span; times are performance.now() values. */
  record(stage: Stage, start: number, end: number) {
    if (this.size === this.stage.length) {
      if (this.size >= MAX_SPANS) {
        this.dropped++;
        return;
      }
      this.stage = grow(this.stage, new Uint8Array(this.size * 2));
      this.start = grow(this.start, new Float64Array(this.size * 2));
      this.end = grow(this.end, new Float64Array(this.size * 2));
    }
    this.stage[this.size] = INDEX[stage];
    this.start[this.size] = start;
    this.end[this.size] = Math.max(start, end);
    this.size++;
  }

  /** The request so far: totals per stage and the critical path. */
  summary(now = performance.now()): TimingSummary {
    const total = now - this.origin;
    const count = new Uint32Array(STAGES.length);
    const busy = new Float64Array(STAGES.length);
    const wall = new Float64Array(STAGES.length);
    const path = new Float64Array(STAGES.length);
    // Each span opens at its start and closes at its end, both clipped to
    // the request: a sweep over the sorted edges sees which stages run.
    const edges: number[] = [];
    for (let at = 0; at < this.size; at++) {
      const stage = this.stage[at] ?? 0;
      const from = clip(this.start[at] ?? 0, this.origin, now);
      const to = clip(this.end[at] ?? 0, this.origin, now);
      count[stage] = (count[stage] ?? 0) + 1;
      busy[stage] = (busy[stage] ?? 0) + (to - from);
      if (to > from) edges.push(at, at + this.size);
    }
    const time = (edge: number) =>
      edge < this.size
        ? clip(this.start[edge] ?? 0, this.origin, now)
        : clip(this.end[edge - this.size] ?? 0, this.origin, now);
    edges.sort((left, right) => time(left) - time(right) || right - left);
    const active = new Int32Array(STAGES.length);
    // The stages charged for the current instant, one per kind of work.
    const charged = new Int32Array(STAGES.length);
    const kindTaken = new Uint8Array(STAGES.length);
    let attributed = 0;
    let last = this.origin;
    for (const edge of edges) {
      const at = time(edge);
      if (at > last) {
        const span = at - last;
        let running = 0;
        for (let stage = 0; stage < STAGES.length; stage++)
          if ((active[stage] ?? 0) > 0) {
            wall[stage] = (wall[stage] ?? 0) + span;
            running++;
          }
        if ((active[INDEX.warehouse] ?? 0) > 0) {
          path[INDEX.warehouse] = (path[INDEX.warehouse] ?? 0) + span;
          attributed += span;
        } else if (running > 0) {
          kindTaken.fill(0);
          let shares = 0;
          for (let stage = 0; stage < STAGES.length; stage++) {
            if ((active[stage] ?? 0) === 0) continue;
            // Planning waits on the calls it makes.
            if (stage === INDEX.page_plan && running > 1) continue;
            const kind = KIND[stage] ?? stage;
            if (kindTaken[kind] === 1) continue;
            kindTaken[kind] = 1;
            charged[shares++] = stage;
          }
          for (let share = 0; share < shares; share++) {
            const stage = charged[share] ?? 0;
            path[stage] = (path[stage] ?? 0) + span / shares;
          }
          attributed += span;
        }
        last = at;
      }
      const stage =
        edge < this.size
          ? (this.stage[edge] ?? 0)
          : (this.stage[edge - this.size] ?? 0);
      active[stage] = (active[stage] ?? 0) + (edge < this.size ? 1 : -1);
    }
    const stages: TimingSummary["stages"] = {};
    const criticalPath: TimingSummary["critical_path"] = {};
    STAGES.forEach((stage, at) => {
      if ((count[at] ?? 0) === 0) return;
      stages[stage] = {
        count: count[at] ?? 0,
        wall_ms: ms(wall[at] ?? 0),
        busy_ms: ms(busy[at] ?? 0),
      };
      if ((path[at] ?? 0) > 0) criticalPath[stage] = ms(path[at] ?? 0);
    });
    criticalPath.other = ms(total - attributed);
    const warehouse = wall[INDEX.warehouse] ?? 0;
    return {
      total_ms: ms(total),
      warehouse_ms: ms(warehouse),
      overhead_ms: ms(total - warehouse),
      stages,
      critical_path: criticalPath,
      spans: this.size,
      ...(this.dropped > 0 && { dropped_spans: this.dropped }),
    };
  }
}

export type TimingSummary = {
  /** From the request's arrival to now. */
  total_ms: number;
  /** Wall time with at least one query running in the warehouse. */
  warehouse_ms: number;
  /** total_ms minus warehouse_ms: everything Metrics Book and anfra add. */
  overhead_ms: number;
  /**
   * Each stage seen: its calls, the wall time with at least one running
   * (overlaps counted once) and the sum of their durations.
   */
  stages: Partial<
    Record<Stage, { count: number; wall_ms: number; busy_ms: number }>
  >;
  /**
   * The total split by what runs at each instant: all of it to the
   * warehouse while a query runs there, otherwise shared equally by the
   * kinds of work running, each charged to its most specific stage.
   * `other` is time no stage covers. Adds up to total_ms.
   */
  critical_path: Partial<Record<Stage | "other", number>>;
  spans: number;
  dropped_spans?: number;
};

const storage = new AsyncLocalStorage<RequestTiming>();

type Method = (...callArguments: unknown[]) => unknown;

/** The current request's recorder, if it has one. */
export function currentTiming(): RequestTiming | undefined {
  return storage.getStore();
}

/** Runs `work` with `timing` as its requests' recorder. */
export function withTiming<T>(timing: RequestTiming, work: () => T): T {
  return storage.run(timing, work);
}

/**
 * Runs `work` outside the current request's recorder: background work no
 * reader waits on, or work the request starts and does not wait on yet, such
 * as a query's decision row written while its masking reads run. Its spans
 * are not time the request spent; a later wait on it is, through `timed`.
 */
export function untimed<T>(work: () => T): T {
  return storage.exit(work);
}

/** Runs `work` as a span of `stage` of the current request, if any. */
export function timed<T>(stage: Stage, work: () => Promise<T>): Promise<T> {
  const timing = storage.getStore();
  if (timing === undefined) return work();
  const start = performance.now();
  const done = () => {
    timing.record(stage, start, performance.now());
  };
  let running: Promise<T>;
  try {
    running = work();
  } catch (error) {
    done();
    throw error;
  }
  running.then(done, done);
  return running;
}

/** `timed` for synchronous work. */
export function timedSync<T>(stage: Stage, work: () => T): T {
  const timing = storage.getStore();
  if (timing === undefined) return work();
  const start = performance.now();
  try {
    return work();
  } finally {
    timing.record(stage, start, performance.now());
  }
}

/**
 * Wraps each named method of `target` in place, so every call is a span of
 * `stage`; the object keeps its identity for everyone holding it.
 */
export function timeMethods<T extends object>(
  target: T,
  stage: Stage,
  names: readonly (keyof T & string)[],
): T {
  const methods = target as Record<string, unknown>;
  for (const name of names) {
    const original = methods[name];
    if (typeof original !== "function") continue;
    methods[name] = function (this: unknown, ...callArguments: unknown[]) {
      const timing = storage.getStore();
      if (timing === undefined)
        return (original as Method).apply(this, callArguments);
      const start = performance.now();
      const done = () => {
        timing.record(stage, start, performance.now());
      };
      let answer: unknown;
      try {
        answer = (original as Method).apply(this, callArguments);
      } catch (error) {
        done();
        throw error;
      }
      if (answer instanceof Promise) answer.then(done, done);
      // A callback call (pg's own pool.query calls connect so) ends later
      // and is inside the span of whatever awaits it.
      else if (typeof callArguments.at(-1) !== "function") done();
      return answer;
    };
  }
  return target;
}

/**
 * The spans one anfra query adds: the whole call as anfra time, and inside
 * it the compile and the warehouse's execution from anfra's own steps,
 * placed from the call's start. A query answered without running (anfra
 * reports no execution step) adds no warehouse time.
 */
export function recordEngineQuery(
  timing: RequestTiming,
  start: number,
  end: number,
  timings: QueryTimings | undefined,
) {
  timing.record("anfra", start, end);
  if (timings === undefined) return;
  const steps = timings.steps;
  for (let at = 0; at < steps.length; at++) {
    const step = steps[at];
    if (step === undefined) continue;
    const stage =
      step.step === "compiling_query"
        ? "compile"
        : step.step === "executing_query"
          ? "warehouse"
          : undefined;
    if (stage === undefined) continue;
    const until = steps[at + 1]?.start_ms ?? timings.end_ms;
    timing.record(
      stage,
      Math.min(end, start + step.start_ms),
      Math.min(end, start + until),
    );
  }
}

/**
 * The Server-Timing header of a summary: the totals, then each stage's wall
 * time with its call count. Stage names are this module's fixed vocabulary;
 * nothing a caller or the data chose goes in.
 */
export function serverTiming(summary: TimingSummary): string {
  const entries = [
    `total;dur=${String(summary.total_ms)}`,
    `warehouse;dur=${String(summary.warehouse_ms)}`,
    `overhead;dur=${String(summary.overhead_ms)}`,
  ];
  for (const stage of STAGES) {
    const each = summary.stages[stage];
    if (each === undefined || stage === "warehouse") continue;
    entries.push(
      `${stage};dur=${String(each.wall_ms)};desc="${String(each.count)}"`,
    );
  }
  return entries.join(", ");
}

/**
 * Whether `principal` sees its own request's timing: signed in, and not
 * through a download link, which its owner hands to others.
 */
export function seesTiming(principal: Principal | undefined): boolean {
  return (
    principal !== undefined &&
    principal.kind !== "anonymous" &&
    principal.via !== "download_link"
  );
}

/**
 * `answer` with the request's timing so far, when the caller asked to
 * measure and may see it; otherwise `answer` as it is.
 */
export function measuredAnswer<T extends object>(
  answer: T,
  measure: boolean | undefined,
  principal: Principal,
): T | (T & { timing: TimingSummary }) {
  const timing = storage.getStore();
  return measure === true && timing !== undefined && seesTiming(principal)
    ? { ...answer, timing: timing.summary() }
    : answer;
}

/**
 * The routes whose answer carries a Server-Timing header. Each answers about
 * one thing the caller names and may see, and refuses one it may not, so a
 * hidden thing never reaches a timed answer. A search or a list leaves out
 * what the caller may not see, and its timing would show that something was
 * left out, so no other route is named here. A page read's alerts block
 * leaves out the rules the reader may not see, named by a page definition
 * the reader can already read (docs/security/threat_model.md, "Alerts
 * evaluated as the viewer").
 */
export const TIMED_ROUTES: ReadonlySet<string> = new Set([
  "/api/v1/pages/:path{.+}/read",
  "/api/v1/query",
]);

/**
 * Gives every request a recorder, and a signed-in caller's answer on a timed
 * route a Server-Timing header, unless the answer is a refusal. `route` gives
 * the last pattern that matched, so a middleware that answers a named path
 * below 400 gets the header too; every one that answers early today refuses.
 * A streamed answer's header covers the time before its first byte; its last
 * line carries the rest (rest/pages.ts).
 */
export function requestTiming(
  route: (c: Context) => string,
): MiddlewareHandler<{
  Variables: { principal: Principal };
}> {
  return async (c, next) => {
    const timing = new RequestTiming();
    await withTiming(timing, next);
    const variables: Partial<{ principal: Principal }> = c.var;
    // A refusal carries none: a hidden thing answers exactly like a missing
    // one, and its stage counts could tell them apart.
    if (
      !seesTiming(variables.principal) ||
      c.res.status >= 400 ||
      !TIMED_ROUTES.has(route(c))
    )
      return;
    try {
      c.res.headers.set("Server-Timing", serverTiming(timing.summary()));
    } catch {
      // A response with immutable headers goes out without it.
    }
  };
}

type Middleware = (c: unknown, next: Next) => unknown;

/**
 * Times a middleware as `middleware`: one span until it hands the request on,
 * one from the rest's return until its own, or one span if it answers itself.
 * Its answer, its refusal and the rest's are passed through unchanged.
 */
export function timedMiddleware<H extends Middleware>(handler: H): H {
  const wrapped = (c: unknown, next: Next) => {
    const timing = storage.getStore();
    if (timing === undefined) return handler(c, next);
    let start = performance.now();
    const rest = async () => {
      timing.record("middleware", start, performance.now());
      try {
        await next();
      } finally {
        start = performance.now();
      }
    };
    const done = () => {
      timing.record("middleware", start, performance.now());
    };
    let answer: unknown;
    try {
      answer = handler(c, rest);
    } catch (error) {
      done();
      throw error;
    }
    if (answer instanceof Promise) answer.then(done, done);
    else done();
    return answer;
  };
  return wrapped as H;
}

/**
 * Makes every middleware `app.use` adds from now on a timed one, so the
 * generic path every route takes is named, not left as unexplained time.
 */
export function timeEveryMiddleware<A extends { use: unknown }>(app: A): A {
  const use = app.use as (...handlers: unknown[]) => unknown;
  const timedUse = function (this: unknown, ...handlers: unknown[]) {
    return use.apply(
      this,
      handlers.map((handler) =>
        typeof handler === "function"
          ? timedMiddleware(handler as Middleware)
          : handler,
      ),
    );
  };
  (app as { use: unknown }).use = timedUse;
  return app;
}

function grow<T extends Uint8Array | Float64Array>(from: T, to: T): T {
  to.set(from);
  return to;
}

function clip(value: number, low: number, high: number) {
  return value < low ? low : value > high ? high : value;
}

/** Milliseconds to a tenth. */
function ms(value: number) {
  return Math.round(value * 10) / 10;
}

/**
 * Times every anfra call of `engine` in place: a show is a catalog read, a
 * compile is compile time, and a query is anfra time with its compile and
 * warehouse steps inside. The plan and header checks a query runs as its
 * answer arrives are masking time.
 */
export function timeEngine<T extends SemanticEngine>(engine: T): T {
  timeMethods(engine, "catalog", ["show"]);
  timeMethods(engine, "compile", ["compile"]);
  const query = engine.query.bind(engine);
  const queryRows = engine.queryRows.bind(engine);
  const runCompiled = engine.runCompiled?.bind(engine);
  type Rows = Parameters<SemanticEngine["queryRows"]>[1];
  // Proofs and masking decisions made while an answer streams are mask time.
  const masked = (
    input: Pick<Rows, "verifyPlan" | "onHeader">,
  ): Pick<Rows, "verifyPlan" | "onHeader"> => ({
    ...(input.verifyPlan && {
      verifyPlan: (sql: string) =>
        timed("mask", () => input.verifyPlan?.(sql) ?? Promise.resolve()),
    }),
    ...(input.onHeader && {
      onHeader: (
        columns: Parameters<NonNullable<Rows["onHeader"]>>[0],
        fields: string[],
      ) =>
        timed(
          "mask",
          () => input.onHeader?.(columns, fields) ?? Promise.resolve(),
        ),
    }),
  });
  const measured = async <R extends { timings: QueryTimings }>(
    work: () => Promise<R>,
  ): Promise<R> => {
    const timing = storage.getStore();
    if (timing === undefined) return work();
    const start = performance.now();
    let answer: R | undefined;
    try {
      answer = await work();
      return answer;
    } finally {
      recordEngineQuery(timing, start, performance.now(), answer?.timings);
    }
  };
  engine.query = (principal, input) => measured(() => query(principal, input));
  engine.queryRows = (principal, input, onBatch) =>
    measured(() =>
      queryRows(principal, { ...input, ...masked(input) }, onBatch),
    );
  if (runCompiled !== undefined)
    engine.runCompiled = (principal, input, onBatch) =>
      measured(() =>
        runCompiled(principal, { ...input, ...masked(input) }, onBatch),
      );
  return engine;
}

/**
 * Times every call of a service's methods as `stage`, and of the services
 * its `forPrincipal` and `withReports` views give, which are new objects.
 */
export function timeService<T extends object>(service: T, stage: Stage): T {
  const methods = service as Record<string, unknown>;
  const views = ["forPrincipal", "withReports"];
  timeMethods(
    service,
    stage,
    Object.keys(methods).filter(
      (name) => typeof methods[name] === "function" && !views.includes(name),
    ) as (keyof T & string)[],
  );
  for (const name of views) {
    const view = methods[name];
    if (typeof view !== "function") continue;
    methods[name] = (...callArguments: unknown[]) => {
      const answer: unknown = (view as Method).apply(service, callArguments);
      return answer === service || typeof answer !== "object" || answer === null
        ? answer
        : timeService(answer, stage);
    };
  }
  return service;
}

/** Times the result store and each writer it opens as store time. */
export function timeResults<T extends QueryResultStore>(store: T): T {
  timeMethods(store, "store", ["page", "csv"]);
  const create = store.create.bind(store);
  store.create = (owner, meta) =>
    timed("store", async () =>
      timeMethods(await create(owner, meta), "store", [
        "append",
        "finish",
        "abort",
      ]),
    );
  return store;
}
