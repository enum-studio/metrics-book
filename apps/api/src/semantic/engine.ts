import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { getHeapStatistics } from "node:v8";
import { setTimeout as delay } from "node:timers/promises";
import { createLogger, type Logger } from "../log.js";
import type { Principal } from "../access/principal.js";
import { wideAqlConstant, wideAqlTexts, type WideAql } from "./aql-literals.js";
import {
  inputAqlTexts,
  queryTransforms,
  type QueryTransforms,
} from "./query-input.js";
import {
  createQueryAdmission,
  laneOf,
  QueryAdmissionWait,
  type QueryLane,
} from "./query-admission.js";
import { engineDetail, type EngineDetail } from "./engine-errors.js";
import {
  createAnfraProcesses,
  type AnfraLease,
  type AnfraProcesses,
} from "./anfra-processes.js";
import {
  hasLimitDirective,
  RunnableSql,
  sameNames,
  SERVED_DATA_SOURCE,
  type CompiledColumn,
} from "./runnable-sql.js";
import type { ResultColumn } from "../services/query-results-store.js";
import type { paths } from "@holistics/anfra-sdk/api";
import {
  isObject,
  parseCompiledSql,
  parseLineageResult,
  parseQueryResult,
  parseSearchHits,
  parseShowResult,
  parseStatusResult,
  parseValidateResult,
  parseVersion,
} from "./parse.js";
import type {
  EngineSearchHit,
  LineageResult,
  QueryColumn,
  QueryResult,
  QueryTimings,
  QueryValue,
  ShowResult,
  ValidateResult,
} from "./types.js";

export interface SemanticEngine {
  readonly timeoutMs: number;
  readonly weekStarts: string;
  show(target: {
    dataset?: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<ShowResult>;
  /** Without a limit, a query answers ROW_CAP.default rows. */
  query(
    principal: Principal,
    input: {
      dataset: string;
      aql: string;
      input?: QueryTransforms;
      limit?: number;
      signal?: AbortSignal;
      answerMaxBytes: number;
      /** The query's page position and page read, when a page asks for it. */
      place?: { rank?: number; read?: string };
    },
  ): Promise<QueryResult>;
  queryRows(
    principal: Principal,
    input: {
      dataset: string;
      aql: string;
      input?: QueryTransforms;
      limit: number;
      signal: AbortSignal;
      maxBytes: number;
      place?: { rank?: number; read?: string };
      verifyPlan?: (sql: string) => Promise<void>;
      /** Sees the stream's column header before any row is passed on. */
      onHeader?: (columns: QueryColumn[], fields: string[]) => Promise<void>;
      /** Called once the query's turn at anfra comes, past its lane's queue. */
      onAdmitted?: () => void;
    },
    onBatch: (
      rows: (string | boolean | null)[][],
      signal: AbortSignal,
    ) => Promise<void>,
  ): Promise<{
    columns: ResultColumn[];
    queryColumns: QueryColumn[];
    fields: string[];
    sql: string;
    timings: QueryTimings;
    has_more: boolean;
  }>;
  /**
   * queryRows for SQL anfra already compiled for this dataset, AQL and input:
   * anfra runs it as it is, with no second compile (AGENTS.md rule 4). The
   * SQL comes only as a RunnableSql, never a string. The caller proves it for
   * this request first; verifyPlan sees what anfra says it runs, as a run's
   * does. Refused before anything is sent unless it was compiled for exactly
   * this request, and for a reader with row rules unless this process
   * compiled it. Throws CompiledColumnsChanged, before onHeader or any row,
   * when the answer's columns are not the compile's.
   */
  runCompiled?: (
    principal: Principal,
    input: Parameters<SemanticEngine["queryRows"]>[1] & {
      run: RunnableSql;
      /** Whether a row rule shaped the request. */
      rowScoped: boolean;
    },
    onBatch: Parameters<SemanticEngine["queryRows"]>[2],
  ) => ReturnType<SemanticEngine["queryRows"]>;
  compile(input: {
    dataset: string;
    signal?: AbortSignal;
    input?: QueryTransforms;
    aql: string;
    /**
     * The instant anfra expands today and every relative period from, as
     * an ISO UTC time to the millisecond; now when absent. Only the compile
     * ahead of a UTC day sets it (services/compile-ahead.ts): it is never a
     * caller's, and a query never carries it.
     */
    referenceTime?: string;
    /** The anfra process to compile on, to load a dataset in each one. */
    process?: string;
  }): Promise<{
    sql: string;
    sql_hash: string;
    /** The same SQL as runCompiled takes it; absent when anfra described no columns. */
    run?: RunnableSql;
  }>;
  /** The address of every anfra process the api sends to. */
  processes?(): Promise<readonly string[]>;
  lineage(target: { dataset: string; field: string }): Promise<LineageResult>;
  search(words: string): Promise<EngineSearchHit[]>;
  validate(): Promise<ValidateResult>;
  status(): Promise<{ ok: boolean; version: string }>;
}

/** Rows a query answers: 1,000 unless the caller asks for up to 50,000. */
export const ROW_CAP = { default: 1000, max: 50000 } as const;
// anfra 0.24.0 accepts at most 10,000 rows in a JSON page.
const ANFRA_JSON_MAX = 10_000;
const MIB = 1024 * 1024;
// One query in flight may build an 8 MiB answer that expands about 7.5x on the
// V8 heap, beside the 139 MiB the api holds without one: two fit the 259 MiB
// heap measured at the api's 512 MiB floor.
export const ANFRA_SLOT_HEAP_BYTES = 60 * MIB;
export const ANFRA_BASE_HEAP_BYTES = 139 * MIB;
const ANFRA_QUERIES_DEFAULT = 2;
const ANFRA_QUERIES_MAX = 64;

/**
 * How many anfra queries this process runs at once: ANFRA_QUERIES_IN_FLIGHT,
 * which mb sizing derives from the api's memory on a larger host, else two.
 * A value the heap cannot hold stops start-up, naming the most that fits.
 */
export function anfraQuerySlots(
  environment: Readonly<Record<string, string | undefined>>,
  heapLimitBytes: number,
): number {
  const raw = environment.ANFRA_QUERIES_IN_FLIGHT;
  if (raw === undefined || raw === "") return ANFRA_QUERIES_DEFAULT;
  if (!/^[1-9][0-9]*$/u.test(raw) || Number(raw) > ANFRA_QUERIES_MAX)
    throw new Error(
      `ANFRA_QUERIES_IN_FLIGHT must be an integer from 1 to ${String(ANFRA_QUERIES_MAX)}`,
    );
  const slots = Number(raw);
  if (!Number.isFinite(heapLimitBytes))
    throw new Error("the V8 heap limit is not a number");
  const fit = Math.max(
    1,
    Math.floor(
      (heapLimitBytes - ANFRA_BASE_HEAP_BYTES) / ANFRA_SLOT_HEAP_BYTES,
    ),
  );
  if (slots > fit)
    throw new Error(
      `ANFRA_QUERIES_IN_FLIGHT=${raw} needs ${String(Math.ceil((ANFRA_BASE_HEAP_BYTES + slots * ANFRA_SLOT_HEAP_BYTES) / MIB))} MiB of V8 heap; this process has ${String(Math.floor(heapLimitBytes / MIB))} MiB, which holds ${String(fit)}. Give the api more memory or set ANFRA_QUERIES_IN_FLIGHT=${String(fit)}`,
    );
  return slots;
}

/** anfra queries in flight across the process; the page read sizes its lanes from it. */
export const ANFRA_QUERIES_IN_FLIGHT = anfraQuerySlots(
  process.env,
  getHeapStatistics().heap_size_limit,
);
const ANSWER_CACHE_FLOOR_BYTES = 32 * MIB;
/**
 * The kept answers' budget (services/query-answers.ts): a third of the heap
 * left after the base and every anfra slot, never less than the 32 MiB kept
 * since 2 December, which the 512 MiB api's slots already leave room for.
 */
export function answerCacheBytes(
  heapLimitBytes: number,
  slots: number,
): number {
  const spare =
    heapLimitBytes - ANFRA_BASE_HEAP_BYTES - slots * ANFRA_SLOT_HEAP_BYTES;
  return Math.max(ANSWER_CACHE_FLOOR_BYTES, Math.floor(spare / 3));
}
export const ANSWER_CACHE_BYTES = answerCacheBytes(
  getHeapStatistics().heap_size_limit,
  ANFRA_QUERIES_IN_FLIGHT,
);
// Answers in flight share the heap the api has beyond what it holds with no
// answer being built and what the kept answers grew past their floor; parsing
// expands an answer's wire bytes about 7.5 times.
export const ANSWER_HEAP_EXPANSION = 7.5;
const admission = createQueryAdmission({
  units: ANFRA_QUERIES_IN_FLIGHT,
  heapBytes: Math.max(
    ANFRA_SLOT_HEAP_BYTES,
    getHeapStatistics().heap_size_limit -
      ANFRA_BASE_HEAP_BYTES -
      (ANSWER_CACHE_BYTES - ANSWER_CACHE_FLOOR_BYTES),
  ),
});
/**
 * The admission's size and how busy it is, for work done ahead of readers:
 * the answer warm-up (services/answer-warm-up.ts), which paces itself from
 * the slots, and the compile ahead (services/compile-ahead.ts). Each starts
 * only while no query waits, and the compile ahead only while at least half
 * the slots are free.
 */
export const anfraAdmission = Object.freeze({
  slots: ANFRA_QUERIES_IN_FLIGHT,
  state: () => admission.state(),
  /** Lets a read ahead of a click take turns as its page's own read would. */
  hurry: (prefetch: string) => {
    admission.hurry(prefetch);
  },
});
// Two 4 MiB pages charged twice need 16 MiB; the 50,000-row REST/MCP probe peaked at 253.2 MiB without OOM kills.
export const QUERY_ANSWER_BYTES_HELD = 16 * 1024 * 1024;
// Parsing expands short strings about 7.5x; REST/CLI keep two builds below the heap.
export const QUERY_REST_MAX_BYTES = 8 * 1024 * 1024;
// MCP duplicates structured content as escaped text in its envelope.
export const QUERY_MCP_MAX_BYTES = 2 * 1024 * 1024;
const ANFRA_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
const ANFRA_LINE_MAX_BYTES = 8 * 1024 * 1024;
// Tiny arrays and objects can expand far beyond their wire bytes on the heap.
const ANFRA_JSON_MAX_CONTAINERS = 250_000;
const ANFRA_JSON_MAX_VALUES = 1_000_000;

function anfraResponseCap(answerMaxBytes?: number): number {
  return Math.min(
    answerMaxBytes ?? ANFRA_RESPONSE_MAX_BYTES,
    ANFRA_RESPONSE_MAX_BYTES,
  );
}

export type EngineOptions = {
  admitWarehouseQuery?: () => Promise<void>;
  /** A compile's reference time (SemanticEngine.compile), never a query's. */
  referenceTime?: string;
  anfraUrl: URL;
  timeoutMs: number;
  weekStarts: string;
  signal?: AbortSignal;
  answerMaxBytes?: number;
  logger?: Logger;
  /** Who sends the query, for the order queries reach anfra in. */
  admission?: QueryAdmissionInput;
  /**
   * Called once the query is admitted, before it is sent to anfra. Per query:
   * queryRows sets it on the options it builds for each call.
   */
  onAdmitted?: () => void;
  /** The anfra process to send to while it is served; else the least busy. */
  process?: string;
};

// One pool per ANFRA_URL in this api process, so every engine and probe
// counts the same queries in flight.
const processPools = new Map<string, AnfraProcesses>();

/**
 * The anfra processes behind ANFRA_URL, shared across this api process. The
 * first call for a URL decides how its host is resolved: the system resolver,
 * which in compose is Docker's DNS.
 */
export function anfraProcesses(
  anfraUrl: URL,
  resolve: (host: string) => Promise<readonly string[]> = resolveEvery,
): AnfraProcesses {
  let pool = processPools.get(anfraUrl.href);
  if (pool === undefined) {
    pool = createAnfraProcesses(anfraUrl, { resolve });
    processPools.set(anfraUrl.href, pool);
  }
  return pool;
}

async function resolveEvery(host: string): Promise<readonly string[]> {
  return (await lookup(host, { all: true })).map((each) => each.address);
}

/** Where a query stands in line: its reader, lane, page position and read. */
export type QueryAdmissionInput = {
  reader: string;
  lane: QueryLane;
  rank?: number;
  read?: string;
  prefetch?: string;
};

export function admissionOf(
  principal: Principal,
  place: { rank?: number; read?: string } = {},
): QueryAdmissionInput {
  return {
    reader: `${principal.kind}:${principal.id}`,
    lane: laneOf(principal),
    ...(principal.prefetch && { prefetch: principal.prefetch.id }),
    ...place,
  };
}

export class SemanticRefusal extends Error {
  constructor(
    readonly reason: "operation" | "language" | "limit",
    message: string,
    /** What a caller needs to fix the request, when the refusal measured it. */
    readonly detail?: {
      field: string;
      value: number;
      rule: string;
      suggestion: string;
    },
  ) {
    super(message);
    this.name = "SemanticRefusal";
  }
}

export class AnswerTooLarge extends Error {
  constructor(
    readonly bytes: number,
    readonly cap: number,
    message = "anfra response exceeded its byte limit",
  ) {
    super(message);
    this.name = "AnswerTooLarge";
  }
}
/** A query was cancelled or its deadline expired before a slot was available. */
export class AnfraQueueTimeout extends Error {
  readonly cancelled: boolean;
  constructor(signal?: AbortSignal) {
    super("anfra query slot was not available before its deadline");
    this.name = "AnfraQueueTimeout";
    this.cancelled =
      signal?.reason instanceof DOMException &&
      signal.reason.name === "AbortError";
  }
}

const RETRY_SHAPE_TTL_MS = 10 * 60 * 1000;
const RETRY_SHAPE_MAX = 1024;
const RETRY_BURST = 3;
const RETRY_INTERVAL_MS = 1000;
const refusedRetryShapes = new Map<string, number>();
let retryTokens = RETRY_BURST;
let retryRefilledAt = Date.now();

function takeRetry(shape: string): boolean {
  const now = Date.now();
  // Entries are written in expiry order, so the first live one ends the purge.
  for (const [key, expires] of refusedRetryShapes) {
    if (expires > now) break;
    refusedRetryShapes.delete(key);
  }
  if (refusedRetryShapes.has(shape)) return false;
  retryTokens = Math.min(
    RETRY_BURST,
    retryTokens + Math.max(0, now - retryRefilledAt) / RETRY_INTERVAL_MS,
  );
  retryRefilledAt = now;
  if (retryTokens < 1) return false;
  retryTokens -= 1;
  return true;
}

/** Since the api started: queries given a second process, and queries refused, for lack of memory. */
const outOfMemoryTotals = { retried: 0, refused: 0 };
export const anfraOutOfMemory = (): Readonly<typeof outOfMemoryTotals> => ({
  ...outOfMemoryTotals,
});

function retriable(error: AnfraError): boolean {
  // The query ended without an answer because others held the memory.
  if (error.reason === "out_of_memory") return true;
  // A refusal anfra classified by its message stays refused on a retry.
  if (error.reason !== undefined) return false;
  return (
    (error.status === 500 && error.code === "internal_server_error") ||
    (error.status === 503 && error.code === "sidecar_unavailable")
  );
}

async function admitQuery(
  options: EngineOptions,
  signal: AbortSignal,
  streaming: boolean,
): Promise<() => void> {
  const place = options.admission;
  let release: () => void;
  try {
    release = await admission.admit({
      reader: place?.reader ?? "unknown",
      lane: place?.lane ?? "agent",
      rank: place?.rank ?? 0,
      ...(place?.read !== undefined && { read: place.read }),
      ...(place?.prefetch !== undefined && { prefetch: place.prefetch }),
      // A stream hands its rows on batch by batch, and answers it keeps
      // are charged to their own budget, so it holds what one slot was
      // sized for; a JSON answer is built whole.
      heapBytes: streaming
        ? ANFRA_SLOT_HEAP_BYTES
        : Math.ceil(
            anfraResponseCap(options.answerMaxBytes) * ANSWER_HEAP_EXPANSION,
          ),
      signal,
    });
  } catch (error) {
    if (error instanceof QueryAdmissionWait)
      throw new AnfraQueueTimeout(signal);
    throw error;
  }
  // Granted as its deadline passed: it sends nothing and frees its turn.
  if (signal.aborted) {
    release();
    throw new AnfraQueueTimeout(signal);
  }
  return release;
}

/**
 * anfra refused an operation. Its message reaches the caller only through
 * detail(), which redacts infrastructure and the values the api withheld;
 * Error.message, which the log may carry, never holds it (threat model B3).
 */
export class AnfraError extends Error {
  readonly #fields: Record<string, unknown>;
  readonly #sent: string;
  /** Row-rule values the caller did not send, redacted from detail(). */
  readonly #withheld: readonly string[];
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly code: string | null,
    readonly request_id: string | null,
    /**
     * Not kept: anfra's diagnostics stay in its fields and reach a caller
     * only redacted, through detail(), never as an own property a logger or
     * JSON.stringify could serialize.
     */
    _diagnostics: unknown,
    readonly reason?:
      "relationship_not_found" | "compile_refused" | "out_of_memory",
    engine: { fields?: Record<string, unknown>; sent?: string } = {},
    withheld: readonly string[] = [],
  ) {
    super(
      `anfra answered ${operation} with ${String(status)} ${code ?? "no code"} (${request_id ?? "no request id"})`,
    );
    this.name = "AnfraError";
    this.#fields = engine.fields ?? {};
    this.#sent = engine.sent ?? "";
    this.#withheld = withheld;
  }

  /** What a log or JSON may read of the error: never anfra's text. */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      operation: this.operation,
      status: this.status,
      code: this.code,
      request_id: this.request_id,
      reason: this.reason ?? null,
    };
  }

  /**
   * The same refusal, with these values redacted from its detail too. The
   * caller's own request, when given, replaces the body anfra received as
   * what a quoted value may echo: that body also holds the row rules.
   */
  withholding(values: readonly string[], callerSent?: string): AnfraError {
    if (values.length === 0 && callerSent === undefined) return this;
    return new AnfraError(
      this.operation,
      this.status,
      this.code,
      this.request_id,
      undefined,
      this.reason,
      { fields: this.#fields, sent: callerSent ?? this.#sent },
      [...this.#withheld, ...values],
    );
  }

  /** anfra's message, code and diagnostics, redacted for the caller. */
  detail(): EngineDetail | undefined {
    return engineDetail(this.#fields, {
      sent: this.#sent,
      withheld: this.#withheld,
      // Row rules bound the request: no literal the caller sent is echoed.
      rowScoped: this.#withheld.length > 0,
      // Only a compile or input refusal reads no row; anything else, a
      // query_failed or an engine error, may quote a stored value.
      dataSource:
        (this.reason === undefined || this.reason === "out_of_memory") &&
        this.code !== "query_invalid" &&
        this.code !== "validation_failed",
    });
  }
}

/** An operation of anfra 0.28.0's core API, as the SDK names it. */
export type CoreOperation = keyof paths;

/**
 * The core API operations that may reach anfra (threat model B3), each with
 * the only keys its body may carry. Not core.ingest, core.query.validate,
 * core.query.export or anfra's /mcp, nor anything a later anfra adds, until
 * it is listed here. Only the bounded stream may omit a query page size.
 */
const OPERATIONS = {
  "/core.show": ["fqn"],
  "/core.query": ["dataset", "query", "lang", "page_size", "input"],
  "/core.query.compile": ["dataset", "query", "lang", "input"],
  "/core.lineage": ["targets"],
  "/core.search": ["query"],
  "/core.validate": [],
  "/core.status": [],
  "/core.version": [],
} satisfies Partial<Record<CoreOperation, readonly string[]>>;
const BODY_KEYS: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries(OPERATIONS),
);
export const ANFRA_OPERATIONS: readonly string[] = [...BODY_KEYS.keys()];

function wideRefusal(wide: WideAql): SemanticRefusal {
  return new SemanticRefusal("limit", wide.message, {
    field: wide.field,
    value: wide.value,
    rule: wide.rule,
    suggestion:
      "Filter on a column instead of a long constant, or send a shorter value.",
  });
}

/** The body anfra may receive for operation, or a refusal. */
function admit(
  operation: string,
  body: unknown,
  streaming = false,
): Record<string, unknown> {
  if (streaming && operation !== "/core.query") {
    throw new SemanticRefusal("operation", "only /core.query may stream");
  }
  const keys = streaming
    ? OPERATIONS["/core.query"].filter((key) => key !== "page_size")
    : BODY_KEYS.get(operation);
  if (keys === undefined) {
    throw new SemanticRefusal(
      "operation",
      `${operation} is not an operation the api passes to anfra`,
    );
  }
  if (!isObject(body)) {
    throw new SemanticRefusal("operation", `${operation} takes an object`);
  }
  const unlisted = Object.keys(body).find((key) => !keys.includes(key));
  if (unlisted !== undefined) {
    throw new SemanticRefusal(
      "operation",
      `${operation} takes no ${unlisted} from the api`,
    );
  }
  if (operation === "/core.query" && typeof body.query === "string") {
    const wide = wideAqlConstant(body.query);
    if (wide !== undefined) throw wideRefusal(wide);
  }
  if (keys.includes("lang") && body.lang !== "aql") {
    throw new SemanticRefusal(
      "language",
      `${operation} takes AQL only, and this asks for ${String(body.lang)}`,
    );
  }
  if (body.input !== undefined) {
    const input = queryTransforms.safeParse(body.input);
    if (!input.success)
      throw new SemanticRefusal(
        "operation",
        "query input has an invalid shape",
      );
    // The input's conditions are raw AQL too: the same scan, one shared budget.
    if (operation === "/core.query") {
      const wide = wideAqlTexts(inputAqlTexts(input.data));
      if (wide !== undefined) throw wideRefusal(wide);
    }
  }
  if (keys.includes("page_size"))
    checkRows(body.page_size, ANFRA_JSON_MAX, "page size");
  return body;
}

function checkRows(
  rows: unknown,
  max: number,
  field: "page size" | "row cap",
): void {
  const capped =
    typeof rows === "number" &&
    Number.isInteger(rows) &&
    rows >= 1 &&
    rows <= max;
  if (!capped) {
    throw new SemanticRefusal(
      "limit",
      `a query ${field} must be 1 to ${String(max)}, not ${String(rows)}`,
    );
  }
}

type Send = (
  operation: CoreOperation,
  body: Record<string, unknown>,
) => Promise<unknown>;

/** An ISO UTC instant to the millisecond, or a refusal. */
function referenceTime(value: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) ||
    new Date(value).toISOString() !== value
  )
    throw new SemanticRefusal(
      "operation",
      "a reference time is an ISO UTC instant such as 2026-12-13T00:00:30.000Z",
    );
  return value;
}

function admittedJson(
  options: EngineOptions,
  operation: string,
  body: unknown,
  streaming: boolean,
): string {
  const admitted = { ...admit(operation, body, streaming) };
  // Project settings enter only after caller-controlled input has been admitted.
  if (operation === "/core.query" || operation === "/core.query.compile")
    admitted.input = {
      ...(isObject(admitted.input) ? admitted.input : {}),
      weekStartDay: options.weekStarts,
      // anfra expands today, last month and every relative period in this
      // zone. Kept answers are keyed by the UTC day, so a project default in
      // another zone would move a period's dates within one key (the
      // compile-each-query-once spec). It overrides any input value, and
      // admission refuses a caller's own timezone before this.
      timezone: "Etc/UTC",
      // The api's own reference time for a compile ahead of a UTC day. The
      // admitted input has no seeds (queryTransforms is strict), so a caller
      // never sets one, and a query never carries it.
      ...(operation === "/core.query.compile" &&
        options.referenceTime !== undefined && {
          seeds: { referenceTime: referenceTime(options.referenceTime) },
        }),
    };
  return JSON.stringify(admitted);
}

function anfraRequest(
  lease: AnfraLease,
  operation: string,
  body: string,
  signal: AbortSignal,
  streaming: boolean,
): Request {
  return new Request(new URL(`/api${operation}`, lease.url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: streaming ? "application/x-ndjson" : "application/json",
    },
    body,
    redirect: "error",
    signal,
  });
}

// The core runs anfra's AQL compiler v2, which refuses AQL as a 422
// query_invalid. anfra's legacy compiler v1 answered some refusals as a 500
// whose message names the compiler, such as a typecheck failure in a
// condition. No served repo runs v1, but those shapes stay classified with
// their security tests, which rule 13 keeps whole. Each is classified only by
// anfra's own shape, the status, the code and a message anchored at its start:
// a data source error (`run query:`) can quote a stored value that merely
// holds the same words.
const COMPILE_REFUSED =
  /^compile AQL for dataset "[^"\n]*": rpc aql\.compile_to_sql error -?\d+: /u;
const RELATIONSHIP_NOT_FOUND =
  /^compile AQL for dataset "[^"\n]*": rpc aql\.compile_to_sql error -?\d+: Relationship not found\. Cannot resolve relationship between selected fields/u;
const RELATIONSHIP_NOT_FOUND_V2 =
  /^compile AQL for dataset "[^"\n]*": Relationship not found\. Cannot resolve relationship between selected fields/u;

// DuckDB's own refusal when a query finds no memory left in its process. A query
// that filled its scratch disk gets the same error, and would fill it again.
const OUT_OF_MEMORY =
  /^run query: Out of Memory Error: (?![^]*max_temp_directory_size)/u;

/** What anfra's refusal says, from its status, code and message. */
export function refusalReason(
  status: number,
  code: string | null,
  message: string | null,
): AnfraError["reason"] {
  if (status === 422 && code === "query_invalid" && message !== null)
    return RELATIONSHIP_NOT_FOUND_V2.test(message)
      ? "relationship_not_found"
      : undefined;
  if (status === 422 && code === "query_failed" && message !== null)
    return OUT_OF_MEMORY.test(message) ? "out_of_memory" : undefined;
  if (status !== 500 || code !== "internal_server_error" || message === null)
    return undefined;
  if (RELATIONSHIP_NOT_FOUND.test(message)) return "relationship_not_found";
  if (COMPILE_REFUSED.test(message)) return "compile_refused";
  return undefined;
}

function anfraError(
  operation: string,
  status: number,
  body: unknown,
  sent = "",
): AnfraError {
  const detail = isObject(body) && isObject(body.error) ? body.error : body;
  const fields = isObject(detail) ? detail : {};
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return new AnfraError(
    operation.slice(1),
    status,
    text(fields.code),
    text(fields.request_id),
    undefined,
    refusalReason(status, text(fields.code), text(fields.message)),
    { fields, sent },
  );
}

/** The answer's columns are not the ones its SQL was compiled with. */
export class CompiledColumnsChanged extends Error {
  constructor() {
    super("anfra answered a compiled query under other columns");
    this.name = "CompiledColumnsChanged";
  }
}

/**
 * The only body that may carry SQL, for runCompiled alone: the statement
 * anfra compiled, on the served data source, and nothing else. anfra takes no
 * dataset, input, page or time zone with SQL. admit() above keeps refusing
 * every language but AQL and every data source, for both senders.
 */
function compiledBody(run: RunnableSql): string {
  if (!RunnableSql.is(run))
    throw new SemanticRefusal(
      "language",
      "only SQL anfra compiled for the api may run",
    );
  return JSON.stringify({
    query: run.sql,
    lang: "sql",
    data_source: SERVED_DATA_SOURCE,
  });
}

async function withAnfraResponse<T>(
  options: EngineOptions,
  operation: CoreOperation,
  /** The body as admittedJson or compiledBody admitted it. */
  admitted: string,
  streaming: boolean,
  consume: (
    response: Response,
    signal: AbortSignal,
    markDelivered: () => void,
  ) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(options.timeoutMs),
    ...(options.signal ? [options.signal] : []),
  ]);
  const shape = createHash("sha256")
    .update(`${operation}\n${admitted}`)
    .digest("hex");
  const processes = anfraProcesses(options.anfraUrl);
  // Each attempt has its own abort, so a failed attempt's connection closes
  // before the retry instead of when the whole call ends.
  let attempt = new AbortController();
  let lease: AnfraLease | undefined;
  let release: (() => void) | undefined;
  let retried = false;
  let outOfMemory: AnfraError | undefined;
  const delivery = { delivered: false };
  try {
    if (operation === "/core.query") {
      release = await admitQuery(options, signal, streaming);
      options.onAdmitted?.();
    }
    // A process is chosen once the query is admitted, so the choice sees
    // the queries in flight when it is sent.
    lease = processes.take(options.process);
    let request = anfraRequest(
      lease,
      operation,
      admitted,
      AbortSignal.any([signal, attempt.signal]),
      streaming,
    );
    for (;;) {
      let kind: "http" | "stream" = "http";
      let error: AnfraError;
      // Whether this attempt's process refused the connection: it read
      // nothing, so the request may go to another process.
      const sent = { refused: false };
      try {
        if (operation === "/core.query") await options.admitWarehouseQuery?.();
        let response: Response;
        try {
          // anfra uses HTTP on private query, which guarded fetch refuses; ANFRA_URL's scheme, port and path at one of its service's addresses, plus one allowlisted operation (AGENTS.md rule 4; threat model B3).
          // nosemgrep: no-fetch-outside-guarded-fetcher
          response = await fetch(request);
        } catch (cause) {
          sent.refused = connectionRefused(cause);
          throw cause;
        }
        if (response.ok && streaming) kind = "stream";
        return await consume(response, signal, () => {
          delivery.delivered = true;
        });
      } catch (cause) {
        // A process that refused the connection read nothing: send once
        // to another, while there is one, unless this one was asked for.
        // Any other failure, a dropped connection or a broken answer
        // included, may come after anfra ran the query, and is never resent
        // here.
        if (
          sent.refused &&
          options.process === undefined &&
          !retried &&
          !signal.aborted &&
          processes.count() > 1
        ) {
          attempt.abort();
          lease.down();
          const refused = lease.address;
          lease.release();
          lease = processes.take(undefined, refused);
          attempt = new AbortController();
          request = anfraRequest(
            lease,
            operation,
            admitted,
            AbortSignal.any([signal, attempt.signal]),
            streaming,
          );
          retried = true;
          continue;
        }
        // The other process is down: the answer is still the first one's.
        if (sent.refused && outOfMemory !== undefined) throw outOfMemory;
        if (!(cause instanceof AnfraError)) throw cause;
        error = cause;
      }
      attempt.abort();
      if (
        retried ||
        signal.aborted ||
        delivery.delivered ||
        !retriable(error) ||
        // Its own memory is as full as before: only another process may do.
        (error.reason === "out_of_memory" &&
          (options.process !== undefined || processes.count() < 2)) ||
        (operation !== "/core.query" && operation !== "/core.query.compile") ||
        !takeRetry(shape)
      )
        throw error;
      const logger = options.logger ?? createLogger("warn");
      if (error.reason === "out_of_memory") outOfMemory = error;
      logger.warn(
        outOfMemory === undefined
          ? "retrying anfra sidecar blip"
          : "retrying anfra out of memory",
        {
          operation,
          kind,
          status: error.status,
          code: error.code,
          request_id:
            error.request_id !== null &&
            /^[A-Za-z0-9_-]{1,64}$/.test(error.request_id)
              ? error.request_id
              : null,
        },
      );
      await delay(200, undefined, { signal }).catch(() => {
        signal.throwIfAborted();
      });
      if (outOfMemory !== undefined) {
        const before = lease.address;
        lease.release();
        lease = processes.take(undefined, before);
        // The others left meanwhile, or the first call went to the host's own
        // name, before the addresses were known: this may be the full one.
        if (lease.address === before || before === options.anfraUrl.hostname)
          throw outOfMemory;
        outOfMemoryTotals.retried += 1;
      }
      attempt = new AbortController();
      request = anfraRequest(
        lease,
        operation,
        admitted,
        AbortSignal.any([signal, attempt.signal]),
        streaming,
      );
      retried = true;
    }
  } catch (cause) {
    if (
      cause instanceof AnfraError &&
      cause.reason === "out_of_memory" &&
      !signal.aborted
    )
      outOfMemoryTotals.refused += 1;
    if (retried && cause instanceof AnfraError && retriable(cause)) {
      refusedRetryShapes.delete(shape);
      refusedRetryShapes.set(shape, Date.now() + RETRY_SHAPE_TTL_MS);
      if (refusedRetryShapes.size > RETRY_SHAPE_MAX) {
        const oldest = refusedRetryShapes.keys().next().value;
        if (oldest !== undefined) refusedRetryShapes.delete(oldest);
      }
    }
    if (cause instanceof AnfraQueueTimeout) throw cause;
    if (
      signal.aborted &&
      signal.reason instanceof DOMException &&
      signal.reason.name === "TimeoutError"
    ) {
      throw new Error(
        `anfra did not answer ${operation} within ${String(options.timeoutMs)} ms`,
        { cause },
      );
    }
    throw cause;
  } finally {
    controller.abort();
    lease?.release();
    release?.();
  }
}

async function* readResponse(
  body: ReadableStream<Uint8Array> | null,
  cap = ANFRA_RESPONSE_MAX_BYTES,
): AsyncGenerator<Uint8Array> {
  if (body === null) throw new Error("anfra answered without a body");
  const reader = body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      bytes += value.byteLength;
      if (bytes > cap) throw new AnswerTooLarge(bytes, cap);
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

type JsonBudget = { containers: number; values: number };

function checkJsonComplexity(text: string, budget: JsonBudget): void {
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charCodeAt(index);
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === 92) escaped = true;
      else if (character === 34) quoted = false;
    } else if (character === 34) quoted = true;
    else {
      if (character === 91 || character === 123) {
        budget.containers += 1;
        if (budget.containers > ANFRA_JSON_MAX_CONTAINERS)
          throw new Error("anfra response exceeded its container limit");
      }
      if (
        character === 91 ||
        character === 123 ||
        character === 44 ||
        character === 58
      ) {
        budget.values += 1;
        if (budget.values > ANFRA_JSON_MAX_VALUES)
          throw new Error("anfra response exceeded its value limit");
      }
    }
  }
}

function parseAnfraJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("anfra's answer was not valid JSON");
  }
}

async function readJson(
  body: ReadableStream<Uint8Array> | null,
  cap?: number,
): Promise<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for await (const chunk of readResponse(body, cap))
    text += decoder.decode(chunk, { stream: true });
  text += decoder.decode();
  checkJsonComplexity(text, { containers: 0, values: 0 });
  return text.trim() === "" ? undefined : parseAnfraJson(text);
}

/** The plain sender always requires a bounded JSON query page. */
export function createAnfraSender(options: EngineOptions): Send {
  return async (operation, body) =>
    withAnfraResponse(
      options,
      operation,
      admittedJson(options, operation, body, false),
      false,
      async (response) => {
        const cap = response.ok
          ? options.answerMaxBytes
          : anfraResponseCap(options.answerMaxBytes);
        const answer = await readJson(response.body, cap);
        if (!response.ok)
          throw anfraError(
            operation,
            response.status,
            answer,
            JSON.stringify(body),
          );
        return answer;
      },
    );
}

async function readLines(
  body: ReadableStream<Uint8Array> | null,
  handle: (text: string) => Promise<boolean>,
  cap = ANFRA_RESPONSE_MAX_BYTES,
): Promise<void> {
  let parts: Uint8Array[] = [];
  let pendingBytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of readResponse(body, cap)) {
    let start = 0;
    while (start < chunk.byteLength) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.byteLength : newline;
      const length = end - start;
      if (pendingBytes + length > Math.min(ANFRA_LINE_MAX_BYTES, cap))
        throw new AnswerTooLarge(
          pendingBytes + length,
          Math.min(ANFRA_LINE_MAX_BYTES, cap),
          "anfra stream exceeded its line limit",
        );
      parts.push(chunk.subarray(start, end));
      pendingBytes += length;
      if (newline < 0) break;
      if (await handle(decoder.decode(Buffer.concat(parts, pendingBytes))))
        return;
      parts = [];
      pendingBytes = 0;
      start = newline + 1;
    }
  }
  if (pendingBytes > 0)
    await handle(decoder.decode(Buffer.concat(parts, pendingBytes)));
}

type QueryStream = {
  /** The body anfra received, for the redaction of its errors. */
  sent: string;
  budget: JsonBudget;
  limit: number;
  started: number;
  compiled?: Record<string, unknown>;
  answer?: QueryResult;
  columns?: ResultColumn[];
  summary?: Pick<QueryResult, "has_more" | "timings">;
  records: QueryValue[][];
  rowCount: number;
  markDelivered: () => void;
  onBatch?: Parameters<SemanticEngine["queryRows"]>[2];
  verifyPlan?: (sql: string) => Promise<void>;
  onHeader?: (columns: QueryColumn[], fields: string[]) => Promise<void>;
  /** For runCompiled: the SQL anfra must say it runs, and its columns. */
  run?: RunnableSql;
  truncated: boolean;
  ended: boolean;
};

/**
 * A SQL run's columns as an AQL run's are: what the compile said each output
 * is, with the types of the run's own header (anfra's describeColumns). anfra
 * names a SQL run's columns by the warehouse alone, so masking, the audit and
 * the stored result all read these. Every name must be the compile's, in
 * order and byte for byte, or the answer is refused before its first row.
 */
function describedColumns(
  compiled: readonly CompiledColumn[],
  event: Record<string, unknown>,
): unknown[] {
  const { columns, fields } = event;
  const names = compiled.map((column) => column.name);
  if (
    !Array.isArray(columns) ||
    !Array.isArray(fields) ||
    !fields.every((field) => typeof field === "string") ||
    !sameNames(fields, names) ||
    !sameNames(
      columns.map((column: unknown) =>
        isObject(column) && typeof column.name === "string" ? column.name : "",
      ),
      names,
    )
  )
    throw new CompiledColumnsChanged();
  return compiled.map((column, index) => {
    const answered = columns[index] as Record<string, unknown>;
    return {
      ...column,
      ...(answered.arrow_type !== undefined && {
        arrow_type: answered.arrow_type,
      }),
      ...(answered.db_type !== undefined && { db_type: answered.db_type }),
    };
  });
}

async function handleQueryEvent(
  text: string,
  state: QueryStream,
  signal: AbortSignal,
): Promise<boolean> {
  if (!text.trim()) return false;
  state.budget.values = 0;
  // The sink releases each event; only the collecting path retains them.
  if (state.onBatch) state.budget.containers = 0;
  checkJsonComplexity(text, state.budget);
  const event = parseAnfraJson(text);
  if (!isObject(event)) throw new Error("anfra sent a malformed stream event");
  switch (event.type) {
    case "start":
    case "status":
    case "warehouse_query":
    case "ping":
      return false;
    case "compiled":
      if (state.compiled !== undefined || state.answer !== undefined)
        throw new Error("anfra repeated stream compilation");
      if (state.verifyPlan) {
        if (typeof event.sql !== "string")
          throw new Error("Missing compiled query");
        await state.verifyPlan(event.sql);
      }
      if (state.run !== undefined && event.sql !== state.run.sql)
        throw new Error("anfra ran SQL other than the SQL it was sent");
      state.compiled = {
        sql: event.sql,
        ...(event.aql === undefined ? {} : { aql: event.aql }),
      };
      break;
    case "header":
      if (state.compiled === undefined || state.answer !== undefined)
        throw new Error("anfra sent an unexpected stream header");
      state.answer = parseQueryResult(
        {
          ...state.compiled,
          columns:
            state.run === undefined
              ? event.columns
              : describedColumns(state.run.columns, event),
          result: { fields: event.fields, records: [] },
          has_more: false,
          timings: { steps: [], end_ms: 0 },
        },
        "core.query",
      );
      if (state.onHeader)
        await state.onHeader(state.answer.columns, state.answer.result.fields);
      if (state.onBatch) state.columns = state.answer.columns.map(resultColumn);
      break;
    case "rows": {
      if (state.answer === undefined || state.summary !== undefined)
        throw new Error(
          "anfra sent rows outside the stream header and summary",
        );
      if (!Array.isArray(event.records))
        throw new Error("anfra sent malformed stream records");
      const records = parseQueryResult(
        {
          ...state.answer,
          result: {
            fields: state.answer.result.fields,
            records: event.records.slice(0, state.limit - state.rowCount),
          },
        },
        "core.query",
      ).result.records;
      if (records.length === 0) break;
      state.markDelivered();
      state.rowCount += records.length;
      const onBatch = state.onBatch;
      if (onBatch) {
        const interrupted = Promise.withResolvers<never>();
        const cancel = () => {
          interrupted.reject(signal.reason);
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await Promise.race([
            Promise.resolve().then(() => {
              signal.throwIfAborted();
              return onBatch(
                records.map((row) =>
                  row.map((cell) =>
                    typeof cell === "object" && cell !== null
                      ? JSON.stringify(cell)
                      : cell,
                  ),
                ),
                signal,
              );
            }),
            interrupted.promise,
          ]);
          signal.throwIfAborted();
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      } else state.records.push(...records);
      if (state.rowCount >= state.limit) {
        state.truncated = true;
        return true;
      }
      break;
    }
    case "summary": {
      if (state.answer === undefined || state.summary !== undefined)
        throw new Error("anfra sent an unexpected stream summary");
      const parsed = parseQueryResult(
        { ...state.answer, has_more: event.has_more, timings: event.timings },
        "core.query",
      );
      state.summary = { has_more: parsed.has_more, timings: parsed.timings };
      break;
    }
    case "end":
      if (event.status !== "succeeded") {
        if (isObject(event.error) && typeof event.error.status === "number")
          throw anfraError(
            "/core.query",
            event.error.status,
            event.error,
            state.sent,
          );
        throw new Error("anfra query stream failed");
      }
      state.ended = true;
      return true;
    default:
      throw new Error("anfra sent an unknown stream event");
  }
  return false;
}

function finishQuery(state: QueryStream): QueryResult {
  if (
    state.answer === undefined ||
    (!state.truncated && (state.summary === undefined || !state.ended))
  ) {
    throw new Error("anfra query stream ended before its answer completed");
  }
  const answer = {
    ...state.answer,
    result: { fields: state.answer.result.fields, records: state.records },
  };
  if (state.summary !== undefined && !state.truncated)
    return { ...answer, ...state.summary };
  return {
    ...answer,
    has_more: true,
    timings: { steps: [], end_ms: performance.now() - state.started },
  };
}

type StreamCall = {
  operation: CoreOperation;
  /** The body as it was admitted. */
  admitted: string;
  /** What an error may echo: the request in the caller's own language. */
  sent: string;
  limit: number;
  onBatch?: Parameters<SemanticEngine["queryRows"]>[2];
  onColumns?: (columns: ResultColumn[]) => void;
  verifyPlan?: (sql: string) => Promise<void>;
  onHeader?: (columns: QueryColumn[], fields: string[]) => Promise<void>;
  run?: RunnableSql;
};

/** One execution, bounded before any unpaged request can leave. */
async function streamQuery(
  options: EngineOptions,
  call: StreamCall,
): Promise<QueryResult> {
  const { operation, limit, onBatch, onColumns, verifyPlan, onHeader } = call;
  const started = performance.now();
  return withAnfraResponse(
    options,
    operation,
    call.admitted,
    true,
    async (response, signal, markDelivered) => {
      if (!response.ok)
        throw anfraError(
          operation,
          response.status,
          await readJson(
            response.body,
            anfraResponseCap(options.answerMaxBytes),
          ),
          call.sent,
        );
      const state: QueryStream = {
        sent: call.sent,
        budget: { containers: 0, values: 0 },
        limit,
        started,
        records: [],
        rowCount: 0,
        markDelivered,
        onBatch,
        verifyPlan,
        ...(onHeader && { onHeader }),
        ...(call.run && { run: call.run }),
        truncated: false,
        ended: false,
      };
      await readLines(
        response.body,
        (text) => handleQueryEvent(text, state, signal),
        options.answerMaxBytes,
      );
      if (state.columns !== undefined && onColumns) {
        markDelivered();
        onColumns(state.columns);
      }
      return finishQuery(state);
    },
  );
}

/** Streams AQL; admit() refuses any other language before it leaves. */
export function createAnfraStreamSender(options: EngineOptions) {
  return async (
    operation: CoreOperation,
    body: Record<string, unknown>,
    limit: number,
    onBatch?: Parameters<SemanticEngine["queryRows"]>[2],
    onColumns?: (columns: ResultColumn[]) => void,
    verifyPlan?: (sql: string) => Promise<void>,
    onHeader?: (columns: QueryColumn[], fields: string[]) => Promise<void>,
  ): Promise<QueryResult> => {
    checkRows(limit, ROW_CAP.max, "row cap");
    return streamQuery(options, {
      operation,
      admitted: admittedJson(options, operation, body, true),
      sent: JSON.stringify(body),
      limit,
      ...(onBatch && { onBatch }),
      ...(onColumns && { onColumns }),
      ...(verifyPlan && { verifyPlan }),
      ...(onHeader && { onHeader }),
    });
  };
}

function resultColumn(column: QueryColumn): ResultColumn {
  const type = column.semantic_type ?? column.arrow_type?.type;
  switch (type) {
    case "number":
    case "decimal":
    case "int":
    case "floating_point":
      return { name: column.name, type: "number" };
    case "date":
      return { name: column.name, type: "date" };
    case "datetime":
    case "timestamp":
      return { name: column.name, type: "timestamp" };
    case "truefalse":
    case "bool":
    case "bit":
      return { name: column.name, type: "boolean" };
    case "text":
    case "json":
    case "utf8":
    case "large_utf8":
      return { name: column.name, type: "string" };
    default:
      throw new Error(`anfra answered unknown column type ${String(type)}`);
  }
}

function checkAnswerBytes(maxBytes: number): void {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0)
    throw new SemanticRefusal(
      "limit",
      `maxBytes must be a positive integer, not ${String(maxBytes)}`,
    );
}

/** One streamed read's own options: its signal, bytes and place in line. */
const rowsOptions = (
  options: EngineOptions,
  principal: Principal,
  input: Parameters<SemanticEngine["queryRows"]>[1],
): EngineOptions => ({
  ...options,
  signal: input.signal,
  answerMaxBytes: input.maxBytes,
  admission: admissionOf(principal, input.place),
  ...(input.onAdmitted && { onAdmitted: input.onAdmitted }),
});

function rowsAnswer(answer: QueryResult, columns: ResultColumn[] | undefined) {
  if (columns === undefined)
    throw new Error("anfra stream ended without result columns");
  return {
    columns,
    queryColumns: answer.columns,
    fields: answer.result.fields,
    sql: answer.sql,
    timings: answer.timings,
    has_more: answer.has_more,
  };
}

export function createSemanticEngine(options: EngineOptions): SemanticEngine {
  const send = createAnfraSender(options);
  const scopedSender = (signal?: AbortSignal) =>
    signal
      ? createAnfraSender({
          ...options,
          signal: AbortSignal.any([
            signal,
            ...(options.signal ? [options.signal] : []),
          ]),
        })
      : send;
  return {
    timeoutMs: options.timeoutMs,
    weekStarts: options.weekStarts,
    async show(target) {
      // anfra 0.25.0 shows datasets only ("is a model, not a dataset").
      if (target.model !== undefined) {
        throw new Error("anfra shows a dataset or the repo, not a model");
      }
      const body = target.dataset === undefined ? {} : { fqn: target.dataset };
      const sender = scopedSender(target.signal);
      const result = parseShowResult(
        await sender("/core.show", body),
        "core.show",
      );
      const datasets =
        result.object.kind === "repo"
          ? result.object.datasets
          : [result.object];
      for (const dataset of datasets) {
        if (dataset.metrics)
          dataset.metrics = dataset.metrics.filter(
            (field) => !/^mb_source_[a-f0-9]{64}$/.test(field.name),
          );
        for (const model of dataset.models ?? [])
          model.fields = model.fields.filter(
            (field) => field.role !== "dimension" || !field.hidden,
          );
      }
      return result;
    },
    async query(principal, input) {
      const limit = input.limit ?? ROW_CAP.default;
      checkRows(limit, ROW_CAP.max, "row cap");
      const body = {
        dataset: input.dataset,
        query: input.aql,
        lang: "aql",
        ...(input.input === undefined ? {} : { input: input.input }),
      };
      const queryOptions = {
        ...options,
        signal: input.signal,
        answerMaxBytes: input.answerMaxBytes,
        admission: admissionOf(principal, input.place),
      };
      if (limit > ANFRA_JSON_MAX)
        return createAnfraStreamSender(queryOptions)(
          "/core.query",
          body,
          limit,
        );
      return parseQueryResult(
        await createAnfraSender(queryOptions)("/core.query", {
          ...body,
          page_size: limit,
        }),
        "core.query",
      );
    },
    async queryRows(principal, input, onBatch) {
      checkAnswerBytes(input.maxBytes);
      let columns: ResultColumn[] | undefined;
      const answer = await createAnfraStreamSender(
        rowsOptions(options, principal, input),
      )(
        "/core.query",
        {
          dataset: input.dataset,
          query: input.aql,
          lang: "aql",
          ...(input.input === undefined ? {} : { input: input.input }),
        },
        input.limit,
        onBatch,
        (mappedColumns) => {
          columns = mappedColumns;
        },
        input.verifyPlan,
        input.onHeader,
      );
      return rowsAnswer(answer, columns);
    },
    async runCompiled(principal, input, onBatch) {
      checkAnswerBytes(input.maxBytes);
      checkRows(input.limit, ROW_CAP.max, "row cap");
      const { run } = input;
      const request = {
        dataset: input.dataset,
        aql: input.aql,
        input: input.input,
      };
      // The request itself passes every check its AQL run would, the scan for
      // wide constants included, before its SQL is sent in its place.
      const asked = {
        dataset: input.dataset,
        query: input.aql,
        lang: "aql",
        ...(input.input === undefined ? {} : { input: input.input }),
      };
      admit("/core.query", asked, true);
      const admitted = compiledBody(run);
      const refused = !run.compiledFor(request)
        ? "SQL runs only for the request it was compiled for"
        : input.rowScoped && run.origin !== "compiled"
          ? "under row rules only SQL this process compiled may run"
          : hasLimitDirective(input.aql)
            ? "a limit: directive is applied outside the compiled SQL"
            : input.verifyPlan === undefined
              ? "compiled SQL runs only with a proof of its plan"
              : undefined;
      if (refused !== undefined) throw new SemanticRefusal("language", refused);
      let columns: ResultColumn[] | undefined;
      const answer = await streamQuery(rowsOptions(options, principal, input), {
        operation: "/core.query",
        admitted,
        // Never the SQL: a word of it is not something the caller sent.
        sent: JSON.stringify(asked),
        limit: input.limit,
        onBatch,
        onColumns: (mappedColumns) => {
          columns = mappedColumns;
        },
        ...(input.verifyPlan && { verifyPlan: input.verifyPlan }),
        ...(input.onHeader && { onHeader: input.onHeader }),
        run,
      });
      return rowsAnswer(answer, columns);
    },
    async compile(input) {
      const body = {
        dataset: input.dataset,
        query: input.aql,
        lang: "aql",
        ...(input.input && { input: input.input }),
      };
      const sender =
        input.referenceTime === undefined && input.process === undefined
          ? scopedSender(input.signal)
          : createAnfraSender({
              ...options,
              ...(input.referenceTime !== undefined && {
                referenceTime: input.referenceTime,
              }),
              ...(input.process !== undefined && { process: input.process }),
              ...(input.signal && {
                signal: AbortSignal.any([
                  input.signal,
                  ...(options.signal ? [options.signal] : []),
                ]),
              }),
            });
      const { sql, columns } = parseCompiledSql(
        await sender("/core.query.compile", body),
        "core.query.compile",
      );
      return {
        sql,
        sql_hash: createHash("sha256").update(sql).digest("hex"),
        ...(columns !== undefined &&
          columns.length > 0 && {
            run: RunnableSql.fromCompile(
              {
                dataset: input.dataset,
                aql: input.aql,
                input: input.input,
              },
              sql,
              columns,
            ),
          }),
      };
    },
    processes: () => anfraProcesses(options.anfraUrl).addresses(),
    async lineage(target) {
      const body = {
        targets: [{ parent: target.dataset, child: target.field }],
      };
      return parseLineageResult(
        await send("/core.lineage", body),
        "core.lineage",
      );
    },
    async search(words) {
      const found = await send("/core.search", { query: [words] });
      return parseSearchHits(found, "core.search");
    },
    async validate() {
      const checked = await send("/core.validate", {});
      return parseValidateResult(checked, "core.validate");
    },
    async status() {
      const [status, version] = await Promise.all([
        send("/core.status", {}),
        send("/core.version", {}),
      ]);
      return {
        ok: parseStatusResult(status, "core.status").server.state === "healthy",
        version: parseVersion(version, "core.version"),
      };
    },
  };
}

/** One anfra process's health: its address and its run's instance id. */
/**
 * Whether a fetch failed because the process refused the connection, so it
 * read no byte of the request: ECONNREFUSED in the cause chain, or in every
 * address a connection attempt tried.
 */
export function connectionRefused(cause: unknown): boolean {
  for (let at = cause, depth = 0; at instanceof Error && depth < 4; depth++) {
    if ((at as Error & { code?: unknown }).code === "ECONNREFUSED") return true;
    if (at instanceof AggregateError)
      return (
        at.errors.length > 0 &&
        at.errors.every((each: unknown) => connectionRefused(each))
      );
    at = at.cause;
  }
  return false;
}

export type EngineProcessHealth = {
  address: string;
  ok: boolean;
  instance?: string;
};

/**
 * Public readiness uses only the allowlisted status call, never engine version.
 * instance is anfra's process id for this run: it changes when anfra restarts.
 * With several anfra processes, each is asked; anfra is ready while one is,
 * and `processes` says which answered and with which instance.
 */
export function createEngineHealthProbe(options: EngineOptions): () => Promise<{
  ok: boolean;
  instance?: string;
  processes?: EngineProcessHealth[];
}> {
  const ask = async (address?: string) => {
    const { server } = parseStatusResult(
      await createAnfraSender({
        ...options,
        ...(address !== undefined && { process: address }),
      })("/core.status", {}),
      "core.status",
    );
    return {
      ok: server.state === "healthy",
      ...(server.instance_id !== undefined && { instance: server.instance_id }),
    };
  };
  return async () => {
    const addresses = await anfraProcesses(options.anfraUrl).addresses();
    if (addresses.length < 2) return ask();
    const answers = await Promise.allSettled(
      addresses.map((each) => ask(each)),
    );
    const first = answers.find((each) => each.status === "rejected");
    if (answers.every((each) => each.status === "rejected"))
      throw first?.reason;
    const processes = answers.map((each, index) => ({
      address: addresses[index] as string,
      ...(each.status === "fulfilled" ? each.value : { ok: false }),
    }));
    return { ok: processes.some((each) => each.ok), processes };
  };
}
