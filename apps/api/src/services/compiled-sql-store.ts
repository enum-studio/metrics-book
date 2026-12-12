import type pg from "pg";
import type { Logger } from "../log.js";
import { passthroughOffList } from "../semantic/passthrough.js";
import {
  queryTransforms,
  type QueryTransforms,
} from "../semantic/query-input.js";
import { SOURCE_CHECK_PREFIX } from "./query-masking.js";
import type { SemanticEngine } from "../semantic/engine.js";
import {
  compiledSqlKey,
  fixedPageDates,
  hasCalendarBound,
  hasIntradayBound,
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
/** What a boot reads back into memory, the most recently used first. */
export const PRELOADED_COMPILES = 1000;
/**
 * And at most this many bytes of SQL, half the memory cache's charge at two
 * bytes a character, so a boot never holds more than the cache would.
 */
export const PRELOADED_SQL_BYTES = 8 * 1024 * 1024;
/** What a boot compiles again for a new definition or compiler, at most. */
export const RECOMPILED_AT_BOOT = 200;
/** How long a boot waits for those compiles before it serves anyway. */
export const BOOT_COMPILE_MS = 15_000;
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

export function sharedCompiledSql(options: {
  memory: CompiledSqlCache;
  pool: pg.Pool;
  engine: Pick<
    SemanticEngine,
    "status" | "weekStarts" | "compile" | "processes"
  >;
  catalog: {
    semanticSourceDigest?: string;
    fixedCalendarSource?: boolean;
    names?(): string[];
  };
  logger: Logger;
  now?: () => number;
}): CompiledSql & {
  warm(): Promise<WarmReport>;
  /** Up to `limit` served datasets, those readers used most recently first. */
  recentDatasets(limit: number): Promise<string[]>;
  /**
   * The SQL warm() read back, the most recently used first, handed over once:
   * the same strings memory keeps, for the plan proofs to parse ahead.
   */
  takePreloaded(): string[];
  /** Loads every dataset again on this anfra process, or on any when none is named. */
  reprobe(process?: string): Promise<void>;
  /** Stops a re-probe between datasets and waits for it. */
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
    await pool.query(
      `insert into compiled_sql
         (key, compiler, dataset, aql, input, semantic_source_digest, utc_day, sql)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (key, compiler) do update
         set sql = excluded.sql, used_at = clock_timestamp()`,
      [
        key,
        stamp,
        shared.dataset,
        shared.aql,
        shared.input === undefined ? null : JSON.stringify(shared.input),
        shared.semanticSourceDigest,
        shared.utcDay,
        sql,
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
  const reprobe = (process?: string): Promise<void> => {
    if (closed) return Promise.resolve();
    asked.add(process);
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
  return {
    ...shared,
    reprobe,
    takePreloaded: () => {
      const taken = preloaded;
      preloaded = [];
      return taken;
    },
    close: async () => {
      closed = true;
      await reprobing;
    },
    recentDatasets: async (limit) =>
      (await probeOrder(pool, catalog)).slice(0, limit),
    warm: () =>
      warmCompiledSql(
        { memory, pool, engine, catalog, logger, now },
        {
          compiler,
          store,
          prune,
          keep: (sql) => {
            preloaded = sql;
          },
        },
      ),
  };
}

export type WarmReport = {
  /** Datasets anfra compiled a probe for, so a reader's first query skips its load. */
  probed: number;
  preloaded: number;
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
  process?: string,
): Promise<number> {
  let probed = 0;
  for (const dataset of datasets) {
    if (stop()) break;
    try {
      await engine.compile({
        dataset,
        aql: DATASET_PROBE,
        ...(process !== undefined && { process }),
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
 * again what readers asked for in the last day under another definition or
 * compiler (a deploy or an anfra upgrade). Waits at most BOOT_COMPILE_MS for
 * those compiles; the rest go on after the api serves.
 */
async function warmCompiledSql(
  context: {
    memory: CompiledSqlCache;
    pool: pg.Pool;
    engine: Pick<SemanticEngine, "compile" | "processes">;
    catalog: {
      semanticSourceDigest?: string;
      fixedCalendarSource?: boolean;
      names?(): string[];
    };
    logger: Logger;
    now: () => number;
  },
  own: {
    compiler: () => Promise<string | null>;
    store: (key: string, sql: string, shared: SharedCompile) => Promise<void>;
    prune: () => Promise<unknown>;
    /** Gets the SQL read back, the most recently used first. */
    keep?: (sql: string[]) => void;
  },
): Promise<WarmReport> {
  const { memory, pool, engine, catalog, logger, now } = context;
  const started = now();
  const report: WarmReport = {
    probed: 0,
    preloaded: 0,
    recompiled: 0,
    left: 0,
    ms: 0,
  };
  const digest = catalog.semanticSourceDigest;
  const stamp = await own.compiler();
  if (digest === undefined || stamp === null) return report;
  const utcDay = utcDayOf(now());
  try {
    await own.prune();
    // Bounded in bytes as well as rows: Postgres holds up to 256 KiB a row.
    const kept = await pool.query<{ key: string; sql: string }>(
      `select key, sql from (
         select key, sql, used_at,
                sum(octet_length(sql)) over (order by used_at desc, key) as bytes
           from compiled_sql
          where compiler = $1 and semantic_source_digest = $2
            and octet_length(sql) <= $3 / 8
          order by used_at desc, key
          limit $4) kept
        where bytes <= $3
        order by used_at desc, key`,
      [stamp, digest, PRELOADED_SQL_BYTES, PRELOADED_COMPILES],
    );
    for (const row of kept.rows.toReversed()) memory.set(row.key, row.sql);
    report.preloaded = kept.rows.length;
    own.keep?.(kept.rows.map((row) => row.sql));
    const asked = await pool.query<{
      dataset: string;
      aql: string;
      input: QueryTransforms | null;
    }>(
      `select dataset, aql, input from (
         select distinct on (dataset, aql, input) dataset, aql, input, used_at
           from compiled_sql
          where used_at > clock_timestamp() - interval '1 day'
            and (compiler <> $1 or semantic_source_digest <> $2)
          order by dataset, aql, input, used_at desc) asked
        order by used_at desc limit $3`,
      [stamp, digest, RECOMPILED_AT_BOOT],
    );
    const pending = asked.rows
      .flatMap((row) => {
        // A stored request is a caller's text. Before anfra sees it again,
        // it passes every check a request passes before it names a reader:
        // well-formed text, a valid input, no reserved name and no
        // passthrough off the list. Masking and row rules are per reader, and
        // a warm-up compiles only: it reads no row.
        const parsed =
          row.input === null ? undefined : queryTransforms.safeParse(row.input);
        if (parsed?.success === false) return [];
        const input = parsed?.data;
        if (
          !row.aql.isWellFormed() ||
          `${row.aql} ${JSON.stringify(input ?? null)}`
            .toLowerCase()
            .includes(SOURCE_CHECK_PREFIX) ||
          passthroughOffList(row.aql, input) !== undefined
        )
          return [];
        const key = compiledSqlKey({
          dataset: row.dataset,
          aql: row.aql,
          input,
          semanticSourceDigest: digest,
        });
        return [{ key, dataset: row.dataset, aql: row.aql, input }];
      })
      .filter((request) => memory.get(request.key) === undefined);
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
      for (const request of pending) {
        try {
          const { sql } = await engine.compile({
            dataset: request.dataset,
            aql: request.aql,
            input: request.input,
          });
          // Kept as a run keeps it (query.ts): no timestamp bounds, and
          // either fixed page dates or no date literal at all.
          if (
            !hasIntradayBound(sql) &&
            ((catalog.fixedCalendarSource === true &&
              fixedPageDates(request.aql, request.input)) ||
              !hasCalendarBound(sql))
          ) {
            memory.set(request.key, sql);
            await own.store(request.key, sql, {
              dataset: request.dataset,
              aql: request.aql,
              input: request.input,
              semanticSourceDigest: digest,
              utcDay,
            });
          }
          report.recompiled += 1;
        } catch {
          // A request the new definition refuses is compiled by its next
          // reader, who gets the refusal; nothing is kept for it.
        }
        report.left -= 1;
      }
    };
    const all = compileAll();
    await Promise.race([
      all,
      new Promise((resolve) => setTimeout(resolve, BOOT_COMPILE_MS).unref()),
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
