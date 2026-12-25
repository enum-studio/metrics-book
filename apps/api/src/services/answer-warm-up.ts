import { createHash, randomUUID } from "node:crypto";
import { withDecisionScope } from "../access/decision-scope.js";
import type { Principal } from "../access/principal.js";
import {
  type ReaderShape,
  shapeKey,
  sortedShape as sorted,
} from "../access/reader-shape.js";
import type { Logger } from "../log.js";
import { WARM_ACCOUNT_PREFIX } from "../semantic/query-admission.js";
import { utcDayOf } from "./compiled-sql.js";
import type { Queryable } from "./freshness.js";
import { readRunsInForce } from "./lineage-flags.js";
import type { PageRead } from "./page-read.js";
import { PAGE_READ_ANFRA_LANES } from "./page-read-lanes.js";
import type { QueryInput, QueryService } from "./query.js";
import { type QueryAnswerCache, servedGeneration } from "./query-answers.js";
import {
  type HomeReads,
  openPageBody,
  type RailQueries,
} from "./visit-queries.js";

// Fills the kept answers (query-answers.ts) before people ask, so a page's
// first read after a publish, a catalog sync, a new UTC day or a restart is
// answered from memory (docs/decisions/semantic.md, "Answers warmed before
// readers ask"). It reads as
// each reader shape would, through the same service a reader's request takes:
// Cerbos decides every read, audit_event records it, the proofs run on the
// SQL, and the answer's rows go only into the kept answers. A read the
// engine failed is read again later, and nothing is read while anfra is down.

/** A reader's shape: what decides its row rules and its mask set. */
export type WarmShape = ReaderShape;

/** One shape's digest, also the access version `/api/v1/me` reports. */
export { shapeKey };

/** At most this many shapes a pass reads for, the most recently seen first. */
export const WARM_SHAPES_MAX = 50;
/** At most this many shapes and repeated reads remembered since start. */
export const WARM_SEEN_MAX = 200;
export const WARM_REPEATS_MAX = 500;
/** How often the publish, catalog and day are looked at. */
export const WARM_POLL_MS = 15_000;
/**
 * The pause after each read, divided by the host's anfra slots: 250 ms at the
 * default two, shorter on a host sized for more (engine.ts,
 * ANFRA_QUERIES_IN_FLIGHT, which mb sizing sets from the api's memory).
 */
export const WARM_PAUSE_SLOT_MS = 500;
/** How often a read waiting for live readers to clear looks again. */
export const WARM_BUSY_RETRY_MS = 100;
/**
 * A page read that kept no answer for a query because the engine failed
 * (an error line of status 500 or more) is read again at a later look, the
 * wait doubling from one poll up to this, while the generation stays.
 */
export const WARM_RETRY_MAX_MS = 10 * 60_000;
/** At most this many failed page reads wait to be read again; later ones are not kept. */
export const WARM_RETRIES_MAX = 5_000;
/**
 * A page read that failed this many times in a row under one generation is
 * not read again until the next: about 8 minutes of waits at the default
 * poll, so a page that always fails costs a few reads, never one per wait.
 */
export const WARM_RETRY_TRIES = 6;

/**
 * How a pass paces itself on a host with `slots` anfra queries in flight: the
 * pause after each read, and how many page reads run at once. A page read
 * sends up to PAGE_READ_ANFRA_LANES queries to anfra together, and the
 * warm-up runs one read per two gates' worth of slots, never fewer than one:
 * with the gate at 3, one read below 12 slots, two at 12 and four at 24, so
 * its reads fill at most half the slots, the half readersFirst leaves free.
 * One read can still fill its whole gate, more than half the slots on a
 * small host or where the gate grows with anfra's processes. A read whose
 * answers are kept already sends nothing to anfra. A live reader who arrives
 * while a warm read runs waits for at most one of its queries, since the
 * background lane hands each freed slot to the reader. A slot count that is
 * not a number of at least 1 counts as 1.
 */
export function warmPacing(slots: number): {
  pauseMs: number;
  parallel: number;
} {
  const units = whole(slots, 1);
  return {
    pauseMs: Math.round(WARM_PAUSE_SLOT_MS / units),
    parallel: Math.max(1, Math.floor(units / (2 * PAGE_READ_ANFRA_LANES))),
  };
}

/** `value` rounded down when it is a finite number of at least 1, else `fallback`. */
const whole = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;

/** What the warm-up reads of the process's anfra admission (query-admission.ts). */
export type WarmAdmission = {
  slots: number;
  state: () => { freeUnits: number; waiting: number };
};
/** A read is read again once asked this often, and only when its input is this small. */
export const WARM_REPEAT_COUNT = 2;
export const WARM_REPEAT_INPUT_BYTES = 16 * 1024;
/** The service account every warm read is decided and audited as. */
export const WARM_ACCOUNT = WARM_ACCOUNT_PREFIX.slice(0, -1);

/**
 * The principal a warm read is decided as: the warm-up's own service account
 * with one reader shape's roles and attributes. Cerbos sees the same roles
 * and attributes a reader of that shape has, so it decides the same, and the
 * read's row rules and mask set are that shape's. Its queries take no query
 * rate tokens (rate-limit.ts): the background admission lane paces them
 * behind every reader. It never answers a request: nothing it reads leaves
 * the process.
 */
export function warmPrincipal(shape: WarmShape): Principal {
  const { roles, attributes } = sorted(shape);
  return {
    kind: "service_account",
    id: `${WARM_ACCOUNT}_${shapeKey(shape)}`,
    roles,
    attributes,
    via: "api",
    client_id: null,
  };
}

/** Whether a principal is the warm-up's own, which the admission runs last. */
export const isWarmPrincipal = (principal: Principal) =>
  principal.kind === "service_account" &&
  principal.id.startsWith(WARM_ACCOUNT_PREFIX);

/** Whose reads teach the warm-up a shape: people and service accounts reading as themselves. */
function readsAsItself(principal: Principal): boolean {
  return (
    (principal.kind === "person" || principal.kind === "service_account") &&
    !isWarmPrincipal(principal) &&
    principal.page_export === undefined &&
    principal.alert_test === undefined &&
    principal.impersonation === undefined &&
    principal.via !== "alert_check"
  );
}

export type WarmReport = {
  trigger: string;
  shapes: number;
  pages: number;
  repeats: number;
  /** The rail's badge queries answered, over every shape. */
  badges: number;
  /** The home's key numbers answered, over every shape. */
  key_numbers: number;
  reads: number;
  refused: number;
  failed: number;
  /** Page reads that failed before, read again in this pass. */
  retried: number;
  /** Page reads that failed WARM_RETRY_TRIES times, not read again. */
  gave_up: number;
  /** Whether the pass stopped because anfra failed its health check. */
  engine_down: boolean;
  skipped_shapes: number;
  stopped: boolean;
  ms: number;
};

export type AnswerWarmUp = ReturnType<typeof createAnswerWarmUp>;

/** One page, or what a visit reads beside its pages. */
type WarmRead = { page: string } | "rail" | "home";
/** One read for one shape, and how many times in a row it failed. */
type WarmPair = { shape: WarmShape; of: WarmRead; tries: number };

/**
 * The heaviest pages first, so the reads that cost most cold are warm
 * soonest after a publish; then the pages most read in the last 7 days;
 * then every other page. A page's weight is the 90th percentile, over
 * people's and agents' reads in the last 7 days, of the time its queries
 * spent in the engine call (admission, compile and warehouse, from each
 * query's audit row in that read). The warm-up's own reads, which wait
 * behind everyone, are left out.
 */
export async function warmPageOrder(
  pool: Queryable,
  pagePaths: readonly string[],
): Promise<string[]> {
  const [heavy, viewed] = await Promise.all([
    pool.query<{ target: string }>(
      `with reads as (
         select distinct request_id, substr(resource_id, 6) as target
           from audit_event
          where at > now() - interval '7 days'
            and resource_kind = 'page' and action = 'view'
            and decision = 'allow' and resource_id like 'page:%'
            and principal_id not like $1
            and prefetch_id is null
       ), costs as (
         select reads.target, reads.request_id, sum(query.duration_ms) as ms
           from reads
           join audit_event query on query.request_id = reads.request_id
          where query.at > now() - interval '7 days 1 hour'
            and query.resource_kind = 'dataset'
            and query.duration_ms is not null
          group by reads.target, reads.request_id
       )
       select target
         from costs
        group by target
        order by percentile_cont(0.9) within group (order by ms) desc, target
        limit 1000`,
      [`${WARM_ACCOUNT_PREFIX.replaceAll("_", "\\_")}%`],
    ),
    pool.query<{ target: string }>(
      `select target
         from recent_visit
        where kind = 'page' and at > now() - interval '7 days'
        group by target
        order by count(*) desc, target
        limit 1000`,
    ),
  ]);
  const known = new Set(pagePaths);
  const order = new Set(
    [...heavy.rows, ...viewed.rows]
      .map((row) => row.target)
      .filter((path) => known.has(path)),
  );
  return [...order, ...pagePaths.filter((path) => !order.has(path))];
}

/**
 * A reader-shapes query that failed runs again after one poll, the wait
 * doubling with each failure in a row up to this, and back to none once it
 * answers.
 */
export const WARM_SHAPES_RETRY_MAX_MS = 5 * 60_000;
/** At most this many recent readers give their shapes to a pass, the most recent first. */
export const WARM_READERS_MAX = 500;

/** A service account's declared roles and attributes (access/service_accounts.yml). */
type DeclaredAccount = Pick<WarmShape, "roles" | "attributes">;

/**
 * The shapes of the people and service accounts who read data in the last 7
 * days, the most recent first, so a pass at start reads for them before any
 * of them reads again. A person's shape is their roles and attributes as the
 * access rules resolve them now (public.access_person, as their sign-in
 * does); a person no rule admits any more gives none. Only roles and
 * attributes leave the database, never the matching assignments. A service account's is
 * what access/service_accounts.yml declares; one removed from it gives none.
 * The warm-up's own accounts are left out.
 */
export async function recentReaderShapes(
  pool: Queryable,
  serviceAccounts: ReadonlyMap<string, DeclaredAccount>,
): Promise<WarmShape[]> {
  const { rows } = await pool.query<{
    kind: string;
    id: string;
    grant: { roles?: unknown; attributes?: unknown } | null;
  }>(
    `with readers as (
       select principal_kind as kind, principal_id as id, max(at) as last
         from audit_event
        where at > now() - interval '7 days'
          and resource_kind = 'dataset' and decision = 'allow'
          and principal_kind in ('person', 'service_account')
          and principal_id not like $1
        group by principal_kind, principal_id
        order by last desc
        limit $2
     )
     select kind, id,
            case when kind = 'person'
                 then public.access_person(id) - 'assignments' end as grant
       from readers
      order by last desc`,
    [`${WARM_ACCOUNT_PREFIX.replaceAll("_", "\\_")}%`, WARM_READERS_MAX],
  );
  const shapes: WarmShape[] = [];
  for (const { kind, id, grant } of rows) {
    if (kind === "service_account") {
      const declared = serviceAccounts.get(id);
      if (declared !== undefined)
        shapes.push({
          roles: [...declared.roles],
          attributes: declared.attributes,
        });
      continue;
    }
    const roles = Array.isArray(grant?.roles)
      ? grant.roles.filter((role): role is string => typeof role === "string")
      : [];
    if (roles.length === 0) continue;
    const attributes = Object.fromEntries(
      Object.entries(
        typeof grant?.attributes === "object" && grant.attributes !== null
          ? grant.attributes
          : {},
      ).map(([name, held]) => [
        name,
        typeof held === "number"
          ? held
          : Array.isArray(held)
            ? held.filter((value): value is string => typeof value === "string")
            : [],
      ]),
    );
    shapes.push({ roles, attributes });
  }
  return shapes;
}

export function createAnswerWarmUp(deps: {
  pool: Queryable;
  pageRead: Pick<PageRead, "start">;
  queries: Pick<QueryService, "queryPageDataset">;
  queryAnswers: QueryAnswerCache;
  /** The badges a reader's rail asks for, where the project declares any. */
  railQueries?: RailQueries;
  /** The home's key numbers, where the project serves the web app. */
  homeReads?: HomeReads;
  /** Every page's path, as the catalog lists them. */
  pagePaths: readonly string[];
  /** The shapes of recent readers (recentReaderShapes), read at each full pass. */
  readerShapes: () => Promise<WarmShape[]>;
  /**
   * Whether anfra answers its health check: a look while it does not reads
   * nothing, so a pass at start never runs before anfra is up, and a pass
   * stops when it fails, leaving the rest to be read again. Without it,
   * always.
   */
  engineHealthy?: () => Promise<boolean>;
  logger: Logger;
  /**
   * The anfra admission every query waits in. A read starts only while no
   * query waits there and at least half its slots are free. A reader who
   * comes later waits behind at most one warm query (warmPacing). Without
   * it, two slots and no back-off.
   */
  admission?: WarmAdmission;
  shapesMax?: number;
  pollMs?: number;
  pauseMs?: number;
  /** Page reads at once; by default warmPacing's. */
  parallel?: number;
  busyRetryMs?: number;
  now?: () => number;
}) {
  const shapesMax = deps.shapesMax ?? WARM_SHAPES_MAX;
  const pacing = warmPacing(deps.admission?.slots ?? 2);
  const pauseMs = deps.pauseMs ?? pacing.pauseMs;
  const parallel = whole(deps.parallel, pacing.parallel);
  const busyRetryMs = whole(deps.busyRetryMs, WARM_BUSY_RETRY_MS);
  const now = deps.now ?? Date.now;
  // Most recently seen last: a Map keeps insertion order.
  const seen = new Map<string, WarmShape>();
  const repeats = new Map<
    string,
    { shape: WarmShape; input: QueryInput; count: number }
  >();
  let warmed: string | undefined;
  // Page reads whose answers the engine failed to give, by shape and page,
  // read again once `retryAt` has passed; how many times in a row they failed.
  const retries = new Map<string, WarmPair>();
  let retryAt = 0;
  let retryRound = 0;
  // How many reader-shapes queries in a row failed, and when the next runs.
  let shapesFailures = 0;
  let shapesRetryAt = 0;
  // Whether a pass anfra cut short owes every shape's repeated reads.
  let repeatsOwed = false;
  // The shapes the last full pass read for, and those first seen since.
  let warmedShapes = new Set<string>();
  const pending = new Map<string, WarmShape>();
  let running: Promise<WarmReport | undefined> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const remember = <T>(
    map: Map<string, T>,
    key: string,
    value: T,
    max: number,
  ) => {
    map.delete(key);
    map.set(key, value);
    for (const oldest of map.keys()) {
      if (map.size <= max) break;
      map.delete(oldest);
    }
  };

  /** What changes every kept answer's key: the runs in force, the catalog, the day. */
  async function trigger(): Promise<{ key: string; runs: string } | undefined> {
    const [inForce, sync] = await Promise.all([
      readRunsInForce(deps.pool),
      deps.pool.query<{ git_sha: string; at: Date | null }>(
        `select git_sha, finished_at as at
           from catalog_sync
          where status = 'passed'
          order by finished_at desc nulls last, started_at desc
          limit 1`,
      ),
    ]);
    // A switch in progress keeps nothing (servedGeneration): wait for it.
    if (!servedGeneration(inForce.stamp)) return undefined;
    const [synced] = sync.rows;
    return {
      runs: inForce.stamp,
      key: JSON.stringify([
        inForce.stamp,
        synced?.git_sha ?? null,
        synced?.at?.toISOString() ?? null,
        utcDayOf(now()),
      ]),
    };
  }

  /**
   * The shapes a full pass reads for; undefined when the reader-shapes query
   * failed, which waits before it runs again and is logged once a streak.
   */
  async function shapes(): Promise<
    { list: WarmShape[]; skipped: number } | undefined
  > {
    let readers: WarmShape[];
    try {
      readers = await deps.readerShapes();
    } catch (error) {
      shapesFailures++;
      const waitMs = Math.min(
        WARM_SHAPES_RETRY_MAX_MS,
        (deps.pollMs ?? WARM_POLL_MS) * 2 ** Math.min(shapesFailures - 1, 20),
      );
      shapesRetryAt = now() + waitMs;
      if (shapesFailures === 1)
        deps.logger.warn("answer warm-up could not read reader shapes", {
          error: error instanceof Error ? error.message : String(error),
          retry_ms: waitMs,
        });
      return undefined;
    }
    if (shapesFailures > 0)
      deps.logger.info("answer warm-up read reader shapes again", {
        failures: shapesFailures,
      });
    shapesFailures = 0;
    shapesRetryAt = 0;
    const all = new Map<string, WarmShape>();
    // Seen since start first, the most recent at the front; then the recent
    // readers before it, which a start has not seen yet.
    for (const [key, shape] of [...seen].reverse()) all.set(key, shape);
    for (const shape of readers) {
      const key = shapeKey(shape);
      if (!all.has(key)) all.set(key, sorted(shape));
    }
    const list = [...all.values()];
    return {
      list: list.slice(0, shapesMax),
      skipped: Math.max(0, list.length - shapesMax),
    };
  }

  const wait = (ms: number) =>
    ms > 0
      ? new Promise<void>((resolve) => setTimeout(resolve, ms).unref())
      : Promise.resolve();

  /** Waits while a query waits for anfra or fewer than half its slots are free. */
  async function readersFirst(): Promise<void> {
    const admission = deps.admission;
    if (admission === undefined) return;
    while (!stopped) {
      const { freeUnits, waiting } = admission.state();
      if (waiting === 0 && freeUnits * 2 >= admission.slots) return;
      await wait(busyRetryMs);
    }
  }

  async function pass(force = false): Promise<WarmReport | undefined> {
    const started = now();
    // anfra down reads nothing: every read would fail, and its audit rows
    // say nothing. The next look tries again.
    if (deps.engineHealthy !== undefined && !(await deps.engineHealthy()))
      return undefined;
    const found = await trigger();
    if (found === undefined) return undefined;
    // A new generation, catalog or day reads for every shape; otherwise only
    // the shapes first seen since, under the generation already warmed, and
    // the page reads that failed, once their wait has passed.
    const full = force || found.key !== warmed;
    const due = !full && retries.size > 0 && now() >= retryAt;
    if (!full && pending.size === 0 && !due && !repeatsOwed) return undefined;
    // A full pass waits while a failed reader-shapes query backs off.
    if (full && now() < shapesRetryAt) return undefined;
    let list: WarmShape[];
    let skipped = 0;
    let again: WarmPair[] = [];
    if (full) {
      // A new generation's answers replace the old one's: free the old at once.
      deps.queryAnswers.dropOtherRuns(found.runs);
      const got = await shapes();
      if (got === undefined) return undefined;
      ({ list, skipped } = got);
      pending.clear();
      retries.clear();
      retryRound = 0;
      warmedShapes = new Set(list.map(shapeKey));
    } else {
      list = [...pending.values()];
      pending.clear();
      for (const shape of list) warmedShapes.add(shapeKey(shape));
      if (due) {
        again = [...retries.values()];
        retries.clear();
      }
    }
    const listed = new Set(list.map(shapeKey));
    const pages = await warmPageOrder(deps.pool, deps.pagePaths);
    // Page by page, each for every shape: the most viewed page is warm for
    // everyone first, and one shape's reads are spread out. A failed read
    // read again comes after the pages of the shapes first seen.
    // The rail is drawn beside every page and the home is where a person
    // lands, so both come before the pages.
    const queryPageDataset = deps.queries.queryPageDataset;
    const railQueries =
      queryPageDataset === undefined ? undefined : deps.railQueries;
    const pairs: WarmPair[] = [
      ...[
        ...(railQueries === undefined ? [] : (["rail"] as const)),
        ...(deps.homeReads === undefined ? [] : (["home"] as const)),
        ...pages.map((page) => ({ page })),
      ].flatMap((of) => list.map((shape) => ({ shape, of, tries: 0 }))),
      ...again,
    ];
    const report: WarmReport = {
      trigger: createHash("sha256")
        .update(found.key)
        .digest("hex")
        .slice(0, 16),
      shapes: list.length,
      pages: pages.length,
      repeats: 0,
      badges: 0,
      key_numbers: 0,
      reads: 0,
      refused: 0,
      failed: 0,
      retried: again.length,
      gave_up: 0,
      engine_down: false,
      skipped_shapes: skipped,
      stopped: false,
      ms: 0,
    };
    /**
     * Whether a read failed, as against a refusal a reader of that shape gets
     * too: the engine failed (500 or more), or a 429, which the warm
     * account's queries no longer get from the query rate limit
     * (rate-limit.ts) but may from anything else that sheds load. A query that
     * ran out of memory is not read again either: it would hold what readers
     * need, and seldom fits the next time.
     */
    const failedOf = (error: unknown) => {
      const { status, code } = error as { status?: number; code?: string };
      if (code === "engine_out_of_memory") return false;
      return status === undefined || status >= 500 || status === 429;
    };
    const settle = async (
      principal: Principal,
      read: () => Promise<void>,
    ): Promise<boolean> => {
      await readersFirst();
      if (stopped) return true;
      let ok = true;
      try {
        await read();
        report.reads++;
      } catch (error) {
        // A shape that may not read a page or dataset is refused as a reader
        // of that shape would be; the warm-up goes on with the next.
        if (failedOf(error)) {
          report.failed++;
          ok = false;
        } else report.refused++;
      }
      await wait(pauseMs);
      return ok;
    };
    const body = openPageBody();
    /**
     * The rail's badges or the home's tiles, one after another. One this
     * shape may not read is counted and left out, as its screen shows no
     * number; one the
     * engine failed fails the read once the others are asked, so it is read
     * again later.
     */
    const readEach = async (
      reads: readonly (() => Promise<unknown>)[],
      count: "badges" | "key_numbers",
    ): Promise<void> => {
      let failed: Error | undefined;
      for (const read of reads) {
        if (stopped) return;
        try {
          await read();
          report[count]++;
        } catch (error) {
          if (!failedOf(error)) report.refused++;
          else
            failed ??=
              error instanceof Error ? error : new Error(String(error));
        }
      }
      if (failed !== undefined) throw failed;
    };
    const readRail = async (principal: Principal) => {
      if (railQueries === undefined || queryPageDataset === undefined) return;
      const badges = await railQueries(principal, randomUUID());
      await readEach(
        badges.map(
          (input) => () =>
            queryPageDataset(principal, input, { requestId: randomUUID() }),
        ),
        "badges",
      );
    };
    const readHome = async (principal: Principal) => {
      if (deps.homeReads === undefined) return;
      await readEach(
        await deps.homeReads(principal, randomUUID()),
        "key_numbers",
      );
    };
    // `parallel` reads at once, half the host's anfra slots. A read
    // whose engine failed for any query, which the read sends as an error
    // line and so keeps no answer for, failed: it is read again later. Once
    // anfra fails its health check the pass stops, and what it had not read
    // waits to be read again.
    const failures: WarmPair[] = [];
    let at = 0;
    for (; at < pairs.length; at += parallel) {
      if (stopped) break;
      if (deps.engineHealthy !== undefined && !(await deps.engineHealthy())) {
        report.engine_down = true;
        break;
      }
      // One decision scope for the reads run side by side, as an HTTP
      // request opens one for a reader's read: each question they ask in a
      // turn goes to Cerbos in one check per principal, and one already
      // asked takes its answer. Without it every question was its own check,
      // asked again by each read and each query (docs/decisions/access.md,
      // "One answer per question in a request").
      await withDecisionScope(() =>
        Promise.all(
          pairs.slice(at, at + parallel).map(async (pair) => {
            const principal = warmPrincipal(pair.shape);
            const { of } = pair;
            const ok = await settle(principal, async () => {
              if (of === "rail") return readRail(principal);
              if (of === "home") return readHome(principal);
              const read = await deps.pageRead.start(
                principal,
                of.page,
                body,
                randomUUID(),
                { interactive: true, stores: () => false },
              );
              let failed: { status: number; code: string } | undefined;
              await read.run((line) => {
                if ("error" in line && failedOf(line.error))
                  failed ??= line.error;
              });
              if (failed !== undefined)
                throw Object.assign(new Error(failed.code), {
                  status: failed.status,
                  code: failed.code,
                });
            });
            if (!ok) failures.push({ ...pair, tries: pair.tries + 1 });
          }),
        ),
      );
    }
    // The heaviest first, so a full list keeps the pages that matter most.
    for (const pair of [...failures, ...pairs.slice(at)]) {
      if (pair.tries >= WARM_RETRY_TRIES) {
        report.gave_up++;
        continue;
      }
      const key = JSON.stringify([shapeKey(pair.shape), pair.of]);
      if (retries.has(key) || retries.size < WARM_RETRIES_MAX)
        retries.set(key, pair);
    }
    // Each round that leaves failed reads waits twice as long as the last
    // before reading them again; one that leaves none starts over. A pass for
    // new shapes alone joins its failures to the wait already set.
    if (retries.size === 0) retryRound = 0;
    else if (full || due || retryRound === 0) {
      retryRound++;
      retryAt =
        now() +
        Math.min(
          WARM_RETRY_MAX_MS,
          (deps.pollMs ?? WARM_POLL_MS) * 2 ** Math.min(retryRound - 1, 20),
        );
    }
    // Repeated reads: REST, MCP and CLI queries and reports asked at least
    // twice, the most asked first, for the shapes this pass reads for.
    const asked = [...repeats.values()]
      .filter(
        ({ shape, count }) =>
          count >= WARM_REPEAT_COUNT &&
          (repeatsOwed || listed.has(shapeKey(shape))),
      )
      .sort((a, b) => b.count - a.count);
    report.repeats = asked.length;
    if (queryPageDataset !== undefined && !report.engine_down)
      for (const { shape, input } of asked) {
        if (stopped) break;
        if (deps.engineHealthy !== undefined && !(await deps.engineHealthy())) {
          report.engine_down = true;
          break;
        }
        const principal = warmPrincipal(shape);
        // A scope of its own, as the API request it repeats had.
        await withDecisionScope(() =>
          settle(principal, async () => {
            await queryPageDataset(principal, input, {
              requestId: randomUUID(),
            });
          }),
        );
      }
    // Repeated reads anfra kept this pass from are read at the next look.
    repeatsOwed = report.engine_down && asked.length > 0;
    // A pass the trigger moved under reads again at the next look.
    const after = await trigger().catch(() => undefined);
    if (after?.key !== found.key) warmed = undefined;
    else if (full) warmed = found.key;
    report.stopped = stopped;
    report.ms = now() - started;
    deps.logger.info("answers warmed", report);
    return report;
  }

  const run = (force = false) => {
    running ??= pass(force)
      .catch((error: unknown) => {
        deps.logger.warn("answer warm-up stopped", {
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };

  return {
    /**
     * Learns a reader's shape from a read it made. A shape first seen since
     * start is warmed alone at the next look, under the generation already
     * warmed; once per shape, so shapes past the caps never keep every look
     * busy.
     */
    observe(principal: Principal) {
      if (!readsAsItself(principal)) return;
      const shape = sorted(principal);
      const key = shapeKey(shape);
      const first = !seen.has(key);
      remember(seen, key, shape, WARM_SEEN_MAX);
      if (first && !warmedShapes.has(key))
        remember(pending, key, shape, shapesMax);
    },
    /** Counts a standalone read (REST, MCP, CLI, a report), to read again once repeated. */
    repeat(principal: Principal, input: QueryInput) {
      // A sorted read is stored, so it is read again by its reader, not here.
      if (!readsAsItself(principal) || input.sort !== undefined) return;
      const text = JSON.stringify(input);
      // A large input is not kept: the memory it holds stays small.
      if (Buffer.byteLength(text) > WARM_REPEAT_INPUT_BYTES) return;
      const shape = sorted(principal);
      const key = createHash("sha256")
        .update(JSON.stringify([shapeKey(shape), text]))
        .digest("hex");
      const before = repeats.get(key);
      remember(
        repeats,
        key,
        { shape, input, count: (before?.count ?? 0) + 1 },
        WARM_REPEATS_MAX,
      );
    },
    /** One pass now, if anything changed since the last; for start-up and tests. */
    pass: (force = false) => run(force),
    /** Looks every pollMs, and warms when the generation, catalog or day changed. */
    start() {
      stopped = false;
      const tick = () => {
        void run().finally(() => {
          if (!stopped)
            timer = setTimeout(tick, deps.pollMs ?? WARM_POLL_MS).unref();
        });
      };
      tick();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await running;
    },
  };
}

/**
 * The query service, teaching the warm-up from every read: each reader's
 * shape, and each read that is not a page read's (which carries its place in
 * the read; the pages are warmed whole) to read again. Nor is one that keeps
 * some rows: repeated without `keepRows`, it would store the whole list.
 */
export function observing<
  Q extends Pick<QueryService, "queryDataset" | "queryPageDataset">,
>(queries: Q, warmUp: () => AnswerWarmUp | undefined): Q {
  const learn = (
    principal: Principal,
    input: QueryInput,
    options: { place?: unknown; keepRows?: unknown } | undefined,
  ) => {
    const warm = warmUp();
    if (warm === undefined) return;
    warm.observe(principal);
    if (options?.place === undefined && options?.keepRows === undefined)
      warm.repeat(principal, input);
  };
  const queryPageDataset = queries.queryPageDataset;
  return {
    ...queries,
    queryDataset: async (principal, input, options) => {
      const answer = await queries.queryDataset(principal, input, options);
      learn(principal, input, options);
      return answer;
    },
    ...(queryPageDataset && {
      queryPageDataset: async (principal, input, options) => {
        const answer = await queryPageDataset(principal, input, options);
        learn(principal, input, options);
        return answer;
      },
    }),
  };
}
