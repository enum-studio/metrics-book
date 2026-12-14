import type pg from "pg";
import type { Logger } from "../log.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { passthroughOffList } from "../semantic/passthrough.js";
import { queryTransforms } from "../semantic/query-input.js";
import { SOURCE_CHECK_PREFIX } from "./query-masking.js";
import {
  AHEAD_PER_PROCESS,
  aheadBudget,
  aheadProcesses,
  aheadOfMidnightAt,
  compileAhead,
  type AheadAdmission,
  type AheadReport,
  type AheadRequest,
} from "./compile-ahead.js";
import {
  DAY_TURN_MS,
  compileDigest,
  type CompileDigests,
  compiledSqlDay,
  compiledSqlHorizon,
  compiledSqlKey,
  nextUtcDayOf,
  utcDayOf,
  type CompiledSql,
  type CompiledSqlCache,
  type SharedCompile,
} from "./compiled-sql.js";

// Compiled SQL kept in Postgres, so every api process, and the next one after
// a restart or a deploy, reads what one of them compiled instead of asking
// anfra again (docs/specs/2026-12-02-compile-each-query-once.md, "Shared
// across processes"). A row holds SQL and what it was compiled from; never a
// decision, a mask or a row of data. Every request still proves the SQL
// before anfra runs it, and requires the SQL anfra streams to equal it.

/** At most this many rows; the least recently used go first. */
export const STORED_COMPILES = 5000;
/** A row nobody read for this long is deleted. */
export const STORED_COMPILE_DAYS = 7;
/**
 * A page query's SQL compiled ahead (compile-pages-ahead.ts) is stored as if
 * a reader had read it this many days short of deletion: it never outranks a
 * reader's row for the boot's probes, read-back or recompiles, and a page
 * nobody reads leaves the table after a day unless a pass compiles it again.
 */
export const PLANNED_COMPILE_DAYS = 1;
const plannedUsedAt = (now: number): Date =>
  new Date(now - (STORED_COMPILE_DAYS - PLANNED_COMPILE_DAYS) * 86_400_000);

/** The pages' default reads, for the boot's compile (compile-pages-ahead.ts). */
export type PlannedPages = {
  requests(): Promise<readonly AheadRequest[]>;
  /** Told once the boot's pass over them settles, inside its budget or after. */
  settled(pass: {
    planned: number;
    compiled: number;
    ms: number;
    failed: boolean;
  }): void;
};
/** What a boot reads back into memory, the most recently used first. */
export const PRELOADED_COMPILES = 1000;
/**
 * And at most this many bytes of SQL, half the memory cache's charge at two
 * bytes a character, so a boot never holds more than the cache would.
 */
export const PRELOADED_SQL_BYTES = 8 * 1024 * 1024;
/**
 * What a boot compiles again, at most, for each anfra process: what readers
 * asked for in the last week under another definition or compiler, or on
 * another UTC day for SQL keyed by its day (compile-ahead.ts, aheadBudget).
 */
export const RECOMPILED_AT_BOOT = AHEAD_PER_PROCESS;
/**
 * How long a boot waits for those compiles before it serves anyway; the
 * rest go on after it serves, behind readers. The api's healthcheck gives a
 * start about a minute (stack/compose.yml).
 */
export const BOOT_COMPILE_MS = 20_000;
/** A SQL row larger than the evidence table's bound is not stored. */
export const STORED_SQL_BYTES = 262_144;
/** used_at is written at most this often for one row. */
const TOUCH_MS = 60 * 60_000;
/** A key this process dropped is not read back from Postgres for a while. */
const DROPPED_MS = 60_000;
/** How often the compiler stamp is read again. */
const COMPILER_READ_MS = 10 * 60_000;

type Row = { sql: string; touch: boolean };

/**
 * The compiler a row was compiled by: anfra's version and the week start the
 * api sends. A row from another compiler is never served, only compiled again.
 */
export async function compilerStamp(
  engine: Pick<SemanticEngine, "status" | "weekStarts">,
): Promise<string> {
  const { version } = await engine.status();
  return `anfra ${version}; week ${engine.weekStarts}`;
}

/**
 * A Postgres error's SQLSTATE, or null for any other error. Read by shape, so
 * this module needs no value from pg: it only ever uses the pool it is given.
 */
function sqlState(error: unknown): string | null {
  // A system error (EPIPE) has a code too, but no severity.
  if (typeof error !== "object" || error === null || !("severity" in error))
    return null;
  const code: unknown = "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code) ? code : null;
}

type AheadEngine = Pick<SemanticEngine, "compile"> & {
  processes?(): Promise<readonly string[]>;
};

export function sharedCompiledSql(options: {
  memory: CompiledSqlCache;
  pool: pg.Pool;
  engine: Pick<SemanticEngine, "status" | "weekStarts"> & AheadEngine;
  /** Readers' anfra admission: compiles ahead wait while it is busy. */
  admission?: AheadAdmission;
  catalog: CompileDigests & {
    fixedCalendarSource?: boolean;
    names?(): string[];
  };
  logger: Logger;
  now?: () => number;
  /** How long boot waits for its compiles: BOOT_COMPILE_MS, shorter in tests. */
  bootMs?: number;
}): CompiledSql & {
  /** The compiler stamp in use, or null while anfra cannot say. */
  compiler: () => Promise<string | null>;
  /**
   * With `planned`, the queries every page's default read sends
   * (compile-pages-ahead.ts), compiled first, inside the same budget.
   */
  warm(planned?: PlannedPages): Promise<WarmReport>;
  /**
   * Compiles the requests whose SQL is not kept yet, behind readers, and
   * keeps them as a run keeps them; the next pass's after a publish or a
   * catalog sync. Each passes the checks a stored request passes first.
   */
  compilePlanned(requests: readonly AheadRequest[]): Promise<AheadReport>;
  /**
   * Before 00:00 UTC: compiles the pages' reads as the next day plans them,
   * whose dates move with the day. SQL that holds on every day is kept now
   * under its key without a day; SQL keyed by its day is compiled from the
   * next day's start and kept under that day, as compileNextDay does.
   */
  compilePlannedTomorrow(
    requests: readonly AheadRequest[],
  ): Promise<AheadReport>;
  /** Up to `limit` served datasets, those readers used most recently first. */
  recentDatasets(limit: number): Promise<string[]>;
  /**
   * The SQL warm() read back, the most recently used first, handed over once:
   * the same strings memory keeps, for the plan proofs to parse ahead.
   */
  takePreloaded(): string[];
  /** Loads every dataset again on this anfra process, or on any when none is named. */
  reprobe(address?: string): Promise<void>;
  /**
   * Compiles the next UTC day's SQL for every request keyed by its day that
   * readers asked for in the last week, now.
   */
  aheadOfMidnight(): Promise<AheadReport | undefined>;
  /** Runs aheadOfMidnight AHEAD_OF_MIDNIGHT_MS before each 00:00 UTC. */
  scheduleAhead(): void;
  /** Stops a re-probe between datasets and a compile ahead, and waits for them. */
  close(): Promise<void>;
} {
  const { memory, pool, engine, catalog, logger } = options;
  const now = options.now ?? Date.now;
  const dropped = new Map<string, number>();
  let stamp: Promise<string | null> | undefined;
  let stampAt = 0;
  let inserts = 0;
  // The compiler is read again every ten minutes, so an anfra replaced
  // under a running api stops reading rows the old one compiled, and a
  // minute after a failed read.
  let stampOk = false;
  const compiler = (): Promise<string | null> => {
    if (
      stamp === undefined ||
      now() - stampAt > (stampOk ? COMPILER_READ_MS : 60_000)
    ) {
      stampAt = now();
      stamp = compilerStamp(engine).then(
        (read) => {
          stampOk = true;
          return read;
        },
        () => {
          stampOk = false;
          return null;
        },
      );
    }
    return stamp;
  };
  const failed = (operation: string) => (error: unknown) => {
    // A Postgres error can quote the failing row, SQL included: log the
    // operation and the error's code only.
    logger.warn("compiled SQL store unavailable", {
      operation,
      code: sqlState(error),
    });
  };
  const store = async (key: string, sql: string, shared: SharedCompile) => {
    const stamp = await compiler();
    if (stamp === null || Buffer.byteLength(sql) > STORED_SQL_BYTES) return;
    // A row compiled ahead keeps its read's age, never a later one.
    await pool.query(
      `insert into compiled_sql
         (key, compiler, dataset, aql, input, semantic_source_digest, utc_day, sql, used_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8,
               least(coalesce($9::timestamptz, clock_timestamp()), clock_timestamp()))
       on conflict (key, compiler) do update
         set sql = excluded.sql,
             used_at = greatest(compiled_sql.used_at, excluded.used_at)`,
      [
        key,
        stamp,
        shared.dataset,
        shared.aql,
        shared.input === undefined ? null : JSON.stringify(shared.input),
        shared.semanticSourceDigest,
        shared.utcDay,
        sql,
        shared.usedAt ?? null,
      ],
    );
    inserts += 1;
    if (inserts % 100 === 0) await prune();
  };
  const prune = () =>
    pool.query(
      `delete from compiled_sql
        where used_at < clock_timestamp() - make_interval(days => $1)
           or (key, compiler) in (
                select key, compiler from compiled_sql
                 order by used_at desc offset $2)`,
      [STORED_COMPILE_DAYS, STORED_COMPILES],
    );
  const shared: CompiledSql = {
    async get(key, stored = true) {
      const kept = memory.get(key);
      if (kept !== undefined || !stored) return kept;
      const until = dropped.get(key);
      if (until !== undefined) {
        if (until > now()) return undefined;
        dropped.delete(key);
      }
      const stamp = await compiler();
      if (stamp === null) return undefined;
      try {
        const { rows } = await pool.query<Row>(
          `select sql, used_at < clock_timestamp() - make_interval(secs => $3) as touch
             from compiled_sql where key = $1 and compiler = $2`,
          [key, stamp, TOUCH_MS / 1000],
        );
        const row = rows[0];
        if (row === undefined) return undefined;
        memory.set(key, row.sql);
        if (row.touch)
          void pool
            .query(
              "update compiled_sql set used_at = clock_timestamp() where key = $1 and compiler = $2",
              [key, stamp],
            )
            .catch(failed("touch"));
        return row.sql;
      } catch (error) {
        failed("read")(error);
        return undefined;
      }
    },
    set(key, sql, kept) {
      memory.set(key, sql);
      dropped.delete(key);
      if (kept !== undefined) void store(key, sql, kept).catch(failed("write"));
    },
    delete(key) {
      memory.delete(key);
      dropped.set(key, now() + DROPPED_MS);
      void pool
        .query("delete from compiled_sql where key = $1", [key])
        .catch(failed("delete"));
    },
  };
  // One re-probe at a time, over every process that restarted; a restart
  // seen while one runs probes once more after it.
  let reprobing: Promise<void> | undefined;
  const asked = new Set<string | undefined>();
  let closed = false;
  const stopped = () => closed;
  const reprobe = (address?: string): Promise<void> => {
    if (closed) return Promise.resolve();
    asked.add(address);
    if (reprobing !== undefined) return reprobing;
    reprobing = (async () => {
      while (asked.size > 0 && !stopped()) {
        const processes = [...asked];
        asked.clear();
        const started = now();
        try {
          const datasets = await probeOrder(pool, catalog);
          const probed = await Promise.all(
            processes.map((each) =>
              probeDatasets(engine, datasets, stopped, undefined, each),
            ),
          );
          logger.info("anfra datasets loaded again", {
            probed: probed.reduce((sum, each) => sum + each, 0),
            datasets: datasets.length,
            processes: processes.length,
            ms: now() - started,
          });
        } catch (error) {
          logger.warn("anfra datasets not loaded again", {
            code: sqlState(error),
          });
        }
      }
    })().finally(() => {
      reprobing = undefined;
    });
    return reprobing;
  };
  let preloaded: string[] = [];
  // Reads what is kept without marking it read: compiling ahead is not a
  // reader.
  const keptUnread = async (key: string): Promise<string | undefined> => {
    const kept = memory.get(key);
    if (kept !== undefined) return kept;
    const stamp = await compiler();
    if (stamp === null) return undefined;
    const { rows } = await pool.query<{ sql: string }>(
      "select sql from compiled_sql where key = $1 and compiler = $2",
      [key, stamp],
    );
    return rows[0]?.sql;
  };
  // One compile ahead of midnight at a time; it stops at the day's turn.
  let ahead: Promise<AheadReport | undefined> | undefined;
  let aheadTimer: NodeJS.Timeout | undefined;
  const aheadOfMidnight = (): Promise<AheadReport | undefined> => {
    if (closed) return Promise.resolve(undefined);
    ahead ??= (async () => {
      const started = now();
      const turn = Date.parse(`${nextUtcDayOf(started)}T00:00:00.000Z`);
      try {
        const report = await compileNextDay(
          { pool, engine, catalog, admission: options.admission, now },
          {
            compiler,
            get: keptUnread,
            store,
            // Stops at the day's turn: what is left is the new day's, which
            // its readers compile.
            stop: () => closed || now() >= turn - DAY_TURN_MS,
          },
        );
        if (report !== undefined)
          logger.info("compiled SQL ahead of midnight", report);
        return report;
      } catch (error) {
        logger.warn("compiled SQL ahead of midnight stopped", {
          code: sqlState(error),
        });
        return undefined;
      }
    })().finally(() => {
      ahead = undefined;
    });
    return ahead;
  };
  // Once a day: after a pass, the next starts before the following midnight.
  let aheadDone = 0;
  const scheduleAhead = () => {
    if (closed || aheadTimer !== undefined) return;
    const at = aheadOfMidnightAt(Math.max(now(), aheadDone));
    aheadTimer = setTimeout(
      () => {
        aheadTimer = undefined;
        aheadDone = Date.parse(`${nextUtcDayOf(now())}T00:00:00.000Z`);
        void aheadOfMidnight().finally(scheduleAhead);
      },
      Math.max(0, at - now()),
    );
    aheadTimer.unref();
  };
  // The pages' planned reads: kept in this process and in the store, a day
  // short of deletion, behind readers.
  const plannedDeps = (stop: () => boolean = stopped) => ({
    engine,
    catalog,
    get: keptUnread,
    keep: async (key: string, sql: string, kept: SharedCompile) => {
      memory.set(key, sql);
      await store(key, sql, kept);
    },
    ...(options.admission && { admission: options.admission }),
    now,
    stop,
  });
  const planned = (requests: readonly AheadRequest[]) =>
    admittedAll(requests).map((request) => ({
      ...request,
      usedAt: plannedUsedAt(now()),
    }));
  return {
    ...shared,
    compiler,
    reprobe,
    aheadOfMidnight,
    scheduleAhead,
    takePreloaded: () => {
      const taken = preloaded;
      preloaded = [];
      return taken;
    },
    close: async () => {
      closed = true;
      if (aheadTimer !== undefined) clearTimeout(aheadTimer);
      aheadTimer = undefined;
      await Promise.all([reprobing, ahead]);
    },
    recentDatasets: async (limit) =>
      (await probeOrder(pool, catalog)).slice(0, limit),
    compilePlanned: (requests) =>
      compileAhead(plannedDeps(), planned(requests), "today"),
    compilePlannedTomorrow: async (requests) => {
      const all = planned(requests);
      // Stops at the day's turn, as compileNextDay does: what is left is the
      // new day's, which its readers compile.
      const turn = Date.parse(`${nextUtcDayOf(now())}T00:00:00.000Z`);
      const untilTurn = () => closed || now() >= turn - DAY_TURN_MS;
      const dayKeyed = (request: AheadRequest) => {
        const horizon = compiledSqlHorizon(catalog, request.aql, request.input);
        return horizon.oneDay && !horizon.anyDay;
      };
      const reports = [
        await compileAhead(
          plannedDeps(untilTurn),
          all.filter((request) => !dayKeyed(request)),
          "today",
        ),
        await compileAhead(
          plannedDeps(untilTurn),
          all.filter(dayKeyed),
          "tomorrow",
        ),
      ];
      return {
        asked: reports.reduce((sum, each) => sum + each.asked, 0),
        present: reports.reduce((sum, each) => sum + each.present, 0),
        kept: reports.reduce((sum, each) => sum + each.kept, 0),
        skipped: reports.reduce((sum, each) => sum + each.skipped, 0),
        moved: reports.reduce((sum, each) => sum + each.moved, 0),
        stopped: reports.some((each) => each.stopped),
        ms: reports.reduce((sum, each) => sum + each.ms, 0),
      };
    },
    warm: (planned) =>
      warmCompiledSql(
        {
          memory,
          pool,
          engine,
          catalog,
          logger,
          now,
          admission: options.admission,
          bootMs: options.bootMs ?? BOOT_COMPILE_MS,
        },
        {
          compiler,
          store,
          prune,
          keep: (sql) => {
            preloaded = sql;
          },
          stop: stopped,
          ...(planned && { planned }),
        },
      ),
  };
}

/**
 * A stored request, as a caller's text, checked as a request is before it
 * names a reader: a valid input, well-formed AQL, no reserved name and no
 * passthrough off the list. Masking and row rules are per reader, and a
 * compile ahead reads no row. Undefined when any check refuses it.
 */
function admittedRequest(row: {
  dataset: string;
  aql: string;
  input: unknown;
}): AheadRequest | undefined {
  const parsed =
    row.input === null || row.input === undefined
      ? undefined
      : queryTransforms.safeParse(row.input);
  if (parsed?.success === false) return undefined;
  const input = parsed?.data;
  if (
    !row.aql.isWellFormed() ||
    `${row.aql} ${JSON.stringify(input ?? null)}`
      .toLowerCase()
      .includes(SOURCE_CHECK_PREFIX) ||
    passthroughOffList(row.aql, input) !== undefined
  )
    return undefined;
  return { dataset: row.dataset, aql: row.aql, input };
}

/** Each request admittedRequest admits, once, in the order given. */
function admittedAll(requests: readonly AheadRequest[]): AheadRequest[] {
  const seen = new Set<string>();
  return requests.flatMap((request) => {
    const admitted = admittedRequest(request);
    if (admitted === undefined) return [];
    const at = JSON.stringify([
      admitted.dataset,
      admitted.aql,
      admitted.input ?? null,
    ]);
    if (seen.has(at)) return [];
    seen.add(at);
    return [admitted];
  });
}

export type WarmReport = {
  /** Datasets anfra compiled a probe for, so a reader's first query skips its load. */
  probed: number;
  preloaded: number;
  /** Queries of the pages' default reads (compile-pages-ahead.ts), and how many were compiled. */
  planned: number;
  plannedCompiled: number;
  recompiled: number;
  left: number;
  ms: number;
};

/** The warm-up's probe: names no field, so it reads no definition's data. */
export const DATASET_PROBE = "explore { measures { probe: 1 } }";

/**
 * Every dataset the api serves, those readers used most recently first. A
 * stored name the catalog does not serve is never probed.
 */
async function probeOrder(
  pool: pg.Pool,
  catalog: { names?(): string[] },
): Promise<string[]> {
  const served = new Set(catalog.names?.() ?? []);
  const used = await pool.query<{ dataset: string }>(
    `select dataset from compiled_sql
      group by dataset order by max(used_at) desc, dataset`,
  );
  return [
    ...used.rows.map((row) => row.dataset).filter((name) => served.has(name)),
    ...[...served].sort(),
  ].filter((name, index, all) => all.indexOf(name) === index);
}

/**
 * Compiles the probe for each dataset, one at a time, so anfra loads it
 * before a reader's first query does; the SQL is discarded. How many loaded.
 */
async function probeDatasets(
  engine: Pick<SemanticEngine, "compile">,
  datasets: readonly string[],
  stop: () => boolean = () => false,
  each: () => void = () => undefined,
  address?: string,
): Promise<number> {
  let probed = 0;
  for (const dataset of datasets) {
    if (stop()) break;
    try {
      await engine.compile({
        dataset,
        aql: DATASET_PROBE,
        ...(address !== undefined && { process: address }),
      });
      probed += 1;
    } catch {
      // A dataset anfra cannot load is its first reader's refusal.
    }
    each();
  }
  return probed;
}

/**
 * At boot: read back the SQL this definition and compiler compiled, the most
 * recently used first. Then, one at a time: compile a probe for every dataset,
 * the most recently used first, because anfra's first compile of a dataset in
 * a fresh process loads it (0.1 to 4 s on a large project, then about 0.1 s),
 * and /core.query pays that even when the api holds the SQL; then compile
 * again, side by side across anfra's processes, what readers asked for in the
 * last week under another definition or compiler (a deploy or an anfra
 * upgrade), or on another day for SQL keyed by its day. Waits at most
 * BOOT_COMPILE_MS for those compiles; the rest go on after the api serves,
 * behind readers.
 */
async function warmCompiledSql(
  context: {
    memory: CompiledSqlCache;
    pool: pg.Pool;
    engine: AheadEngine;
    catalog: CompileDigests & {
      fixedCalendarSource?: boolean;
      names?(): string[];
    };
    logger: Logger;
    now: () => number;
    admission?: AheadAdmission | undefined;
    bootMs: number;
  },
  own: {
    compiler: () => Promise<string | null>;
    store: (key: string, sql: string, shared: SharedCompile) => Promise<void>;
    prune: () => Promise<unknown>;
    /** Gets the SQL read back, the most recently used first. */
    keep?: (sql: string[]) => void;
    /** Stops the compiles still running after it serves, at shutdown. */
    stop?: () => boolean;
    /** The pages' default reads' queries, compiled before what readers asked. */
    planned?: PlannedPages;
  },
): Promise<WarmReport> {
  const { memory, pool, engine, catalog, logger, now } = context;
  const started = now();
  const report: WarmReport = {
    probed: 0,
    preloaded: 0,
    planned: 0,
    plannedCompiled: 0,
    recompiled: 0,
    left: 0,
    ms: 0,
  };
  const digest = catalog.semanticSourceDigest;
  const stamp = await own.compiler();
  if (digest === undefined || stamp === null) return report;
  const utcDay = utcDayOf(now());
  // Each row is current while its digest is its dataset's compile digest now:
  // the dataset's own, or the whole source's for a dataset without one.
  const [named, digests] = datasetDigestColumns(catalog);
  try {
    await own.prune();
    // Bounded in bytes as well as rows: Postgres holds up to 256 KiB a row.
    const kept = await pool.query<{ key: string; sql: string }>(
      `select key, sql from (
         select key, sql, used_at,
                sum(octet_length(sql)) over (order by used_at desc, key) as bytes
           from compiled_sql
          where compiler = $1 and semantic_source_digest = ${CURRENT_DIGEST}
            and octet_length(sql) <= $3 / 8
          order by used_at desc, key
          limit $4) kept
        where bytes <= $3
        order by used_at desc, key`,
      [stamp, digest, PRELOADED_SQL_BYTES, PRELOADED_COMPILES, named, digests],
    );
    for (const row of kept.rows.toReversed()) memory.set(row.key, row.sql);
    report.preloaded = kept.rows.length;
    own.keep?.(kept.rows.map((row) => row.sql));
    const processes = await aheadProcesses(engine);
    const asked = await pool.query<{
      dataset: string;
      aql: string;
      input: unknown;
      changed: boolean;
      used_at: Date;
    }>(
      `select dataset, aql, input, changed, used_at from (
         select distinct on (dataset, aql, input) dataset, aql, input, used_at,
                (compiler <> $1
                 or semantic_source_digest <> ${CURRENT_DIGEST_AT_7}) as changed
           from compiled_sql
          where used_at > clock_timestamp() - make_interval(days => $4)
            and (compiler <> $1
                 or semantic_source_digest <> ${CURRENT_DIGEST_AT_7}
                 or utc_day <> $5::date)
          order by dataset, aql, input, used_at desc) asked
        order by used_at desc limit $3`,
      [
        stamp,
        digest,
        aheadBudget(processes),
        STORED_COMPILE_DAYS,
        utcDay,
        named,
        digests,
      ],
    );
    const pending = asked.rows.flatMap((row) => {
      // A stored request is a caller's text: before anfra sees it again it
      // passes every check a request passes before it names a reader.
      const request = admittedRequest(row);
      if (request === undefined) return [];
      // Another day changes only SQL keyed by its day.
      const day = compiledSqlDay(
        compiledSqlHorizon(catalog, request.aql, request.input),
        now(),
      );
      if (!row.changed && day === undefined) return [];
      const key = compiledSqlKey(
        {
          ...request,
          semanticSourceDigest:
            compileDigest(catalog, request.dataset) ?? digest,
        },
        day,
      );
      // Compiled again, it is as old as the read it was compiled for.
      return memory.get(key) === undefined
        ? [{ ...request, usedAt: row.used_at }]
        : [];
    });
    const probes = await probeOrder(pool, catalog);
    report.left = probes.length + pending.length;
    const compileAll = async () => {
      // Each anfra process loads a dataset on its own first compile of it,
      // so every process is probed, side by side.
      const processes = (await engine.processes?.().catch(() => [])) ?? [];
      const probed = await Promise.all(
        (processes.length > 1 ? processes : [undefined]).map((each, index) =>
          probeDatasets(
            engine,
            probes,
            undefined,
            index === 0
              ? () => {
                  report.left -= 1;
                }
              : undefined,
            each,
          ),
        ),
      );
      report.probed = probed[0] ?? 0;
      // Side by side across anfra's processes, behind any reader once the
      // api serves; kept as a run keeps it.
      const ahead = (each: (compiled: boolean) => void) => ({
        engine,
        catalog,
        get: (key: string) => memory.get(key),
        keep: async (key: string, sql: string, shared: SharedCompile) => {
          memory.set(key, sql);
          await own.store(key, sql, shared);
        },
        ...(context.admission && { admission: context.admission }),
        ...(own.stop && { stop: own.stop }),
        now,
        each: (compiled: boolean) => {
          each(compiled);
          report.left -= 1;
        },
      });
      // Every page's default read first: a page nobody read under this
      // definition has no stored request, and its first reader would
      // compile each of its queries.
      if (own.planned !== undefined) {
        const pages = own.planned;
        const begun = now();
        let failed = false;
        try {
          const planned = admittedAll(await pages.requests()).map(
            (request) => ({ ...request, usedAt: plannedUsedAt(begun) }),
          );
          report.planned = planned.length;
          report.left += planned.length;
          await compileAhead(
            ahead((compiled) => {
              if (compiled) report.plannedCompiled += 1;
            }),
            planned,
            "today",
          );
        } catch (error) {
          failed = true;
          logger.warn("pages not planned ahead", {
            error: error instanceof Error ? error.name : "unknown",
          });
        }
        pages.settled({
          planned: report.planned,
          compiled: report.plannedCompiled,
          ms: now() - begun,
          failed,
        });
      }
      await compileAhead(
        ahead((compiled) => {
          if (compiled) report.recompiled += 1;
        }),
        pending,
        "today",
      );
    };
    const all = compileAll();
    await Promise.race([
      all,
      new Promise((resolve) => setTimeout(resolve, context.bootMs).unref()),
    ]);
  } catch (error) {
    logger.warn("compiled SQL warm-up stopped", {
      code: sqlState(error),
    });
  }
  report.ms = now() - started;
  logger.info("compiled SQL warmed", report);
  return report;
}

/**
 * The datasets with their own compile digest, and the digests, as two
 * columns of one `unnest`: CURRENT_DIGEST reads a row's dataset's from them.
 */
function datasetDigestColumns(
  catalog: CompileDigests & { names?(): string[] },
): [string[], string[]] {
  const named: string[] = [];
  const digests: string[] = [];
  for (const name of catalog.names?.() ?? []) {
    const own = catalog.datasetDigest?.(name);
    if (own === undefined) continue;
    named.push(name);
    digests.push(own);
  }
  return [named, digests];
}

/**
 * The compile digest a compiled_sql row's dataset has now (compileDigest), in
 * SQL: its own from the arrays at $5 and $6 (CURRENT_DIGEST) or $6 and $7
 * (CURRENT_DIGEST_AT_7), or the whole source's at $2.
 */
const CURRENT_DIGEST = `coalesce((select own.digest
    from unnest($5::text[], $6::text[]) as own(dataset, digest)
   where own.dataset = compiled_sql.dataset), $2)`;
const CURRENT_DIGEST_AT_7 = `coalesce((select own.digest
    from unnest($6::text[], $7::text[]) as own(dataset, digest)
   where own.dataset = compiled_sql.dataset), $2)`;

/**
 * Before 00:00 UTC: compiles the next day's SQL for every request keyed by
 * its day that readers asked for in the last week, the most recently used
 * first, so the new day's first readers find it kept. anfra compiles it from
 * the next day's start (compile-ahead.ts). Only requests without row rules
 * are stored, so only they are compiled ahead. Undefined without a digest or
 * a compiler.
 */
async function compileNextDay(
  context: {
    pool: pg.Pool;
    engine: AheadEngine;
    catalog: CompileDigests & { fixedCalendarSource?: boolean };
    admission?: AheadAdmission | undefined;
    now: () => number;
  },
  own: {
    compiler: () => Promise<string | null>;
    get: (key: string) => string | undefined | Promise<string | undefined>;
    store: (key: string, sql: string, shared: SharedCompile) => Promise<void>;
    stop: () => boolean;
  },
): Promise<AheadReport | undefined> {
  const { pool, engine, catalog, now } = context;
  if (catalog.semanticSourceDigest === undefined) return undefined;
  if ((await own.compiler()) === null) return undefined;
  const processes = await aheadProcesses(engine);
  const asked = await pool.query<{
    dataset: string;
    aql: string;
    input: unknown;
    used_at: Date;
  }>(
    `select dataset, aql, input, used_at from (
       select distinct on (dataset, aql, input) dataset, aql, input, used_at
         from compiled_sql
        where used_at > clock_timestamp() - make_interval(days => $2)
        order by dataset, aql, input, used_at desc) asked
      order by used_at desc limit $1`,
    [aheadBudget(processes) * 2, STORED_COMPILE_DAYS],
  );
  const requests = asked.rows
    .flatMap((row) => {
      const request = admittedRequest(row);
      if (request === undefined) return [];
      const horizon = compiledSqlHorizon(catalog, request.aql, request.input);
      // The next day's row is as old as the read it is compiled for.
      return horizon.oneDay && !horizon.anyDay
        ? [{ ...request, usedAt: row.used_at }]
        : [];
    })
    .slice(0, aheadBudget(processes));
  return compileAhead(
    {
      engine,
      catalog,
      get: own.get,
      keep: own.store,
      ...(context.admission && { admission: context.admission }),
      now,
      stop: own.stop,
    },
    requests,
    "tomorrow",
  );
}
