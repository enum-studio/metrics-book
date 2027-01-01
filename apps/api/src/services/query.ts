import { HTTPException } from "hono/http-exception";
import { timed, untimed } from "../http/timing.js";
import { waitForPublication } from "./query-publication.js";
import type { ResultWriterSlots } from "./page-read-lanes.js";
import { verifyRowPlan } from "../semantic/row-plan.js";
import {
  type MaskedField,
  type QueryMasking,
  recheckStoredMasking,
  createPlacementReader,
  dimensionTags,
  placementCacheCatalogs,
  readTagDecisions,
  requestMasking,
  SOURCE_CHECK_PREFIX,
  STORED_RESULT_REFUSAL,
  StoredMaskingChanged,
  type StoredMasking,
  type TagPolicies,
  metricReading,
  type MetricReading,
  withheldMetric,
} from "./query-masking.js";
import { hiddenFields } from "./page-figures.js";
import { readSnapshot } from "./read-snapshot.js";
import {
  publishedRowPolicies,
  resolvedRowRules,
  rowScopeFingerprint,
  spendRowScopeCheck,
} from "./row-scope.js";
import type { RowRule, RowJoin, RowScopeCheck } from "./row-scope.js";
import type {
  MetricDocumentation,
  UncataloguedJoinState,
} from "./catalog-shapes.js";
import { validateQueryRows } from "../semantic/parse.js";
import type { CalendarGrain } from "@metrics-book/charts";
import { ANONYMOUS_LIMITS } from "../config.js";
import {
  enterAnonymousQuery,
  demoRefusal,
  demoResultTooLarge,
} from "../http/anonymous-limits.js";
import { fieldFilters, type QueryTransforms } from "../semantic/query-input.js";
import {
  hasLimitDirective,
  planOutputNames,
  sameNames,
  type RunnableSql,
} from "../semantic/runnable-sql.js";
import {
  governedPassthroughNatives,
  passthroughCall,
  passthroughOffList,
  type OffListCall,
  type PassthroughCall,
} from "../semantic/passthrough.js";
import {
  PLAN_MAX_BYTES,
  planFunctionOffList,
  readsBeyondArguments,
} from "../semantic/masked-plan.js";
import { codeInValue } from "../semantic/aql-text.js";
import { withOneValueConditions } from "../semantic/one-value-filter.js";
import {
  rowScopedExpression,
  type RowScopedExpression,
} from "../semantic/row-scoped-aql.js";
import {
  exportDatasets,
  exportScopedInput,
  outsideExport,
} from "./page-export-conditions.js";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { createLogger, type Logger } from "../log.js";
import {
  type QueryEvidence,
  QueryEvidenceUnavailable,
} from "./query-evidence.js";
import {
  countedPage,
  stageInlinePage,
  resultCursor,
  type QueryResultStore,
  type ResultColumn,
  type ResultTally,
  type ResultWriter,
} from "./query-results-store.js";
import { type LeaveOut, type LeftOut, rowSieve } from "./row-sieve.js";
import {
  type AccessResource,
  type AttributeValue,
  type Authorizer,
  AuthorizerUnavailable,
  DuplicateResource,
} from "../access/authorize.js";
import { NAME } from "../access/catalog.js";
import { linkTo, type LinkTarget } from "./links.js";
import type { Ui } from "./ui.js";
import type { Principal } from "../access/principal.js";
import { accessVersion } from "../access/reader-shape.js";
import {
  type AnswerFlightLead,
  type AnswerFlights,
  answerFlights,
  joinFlight,
} from "./answer-flights.js";
import {
  type AuditEvent,
  type AuditLog,
  AuditUnavailable,
  batchedAuditLog,
  type QueryLog,
  withLeading,
  recordEach,
} from "../audit/audit-log.js";
import type { EngineDetail } from "../semantic/engine-errors.js";
import {
  AnfraError,
  AnswerTooLarge,
  QUERY_REST_MAX_BYTES,
  ROW_CAP,
  QUERY_MCP_MAX_BYTES,
  AnfraQueueTimeout,
  ANSWER_CACHE_BYTES,
  CompiledColumnsChanged,
  ANSWER_HEAP_EXPANSION,
  QUERY_ANSWER_BYTES_HELD,
  type SemanticEngine,
  SemanticRefusal,
} from "../semantic/engine.js";
import type {
  QueryColumn,
  QueryResult,
  ShowDataset,
} from "../semantic/types.js";
import type { ServiceCode } from "./codes.js";
import {
  ServiceError,
  auditedAs,
  notFound,
  unavailable,
} from "./service-error.js";
export {
  ServiceError,
  notFound,
  unavailable,
  type RefusalDetail,
} from "./service-error.js";
import { invalidName, sha256 } from "./audit-name.js";
import { type ApartQuery, MeasuresApart } from "./apart-answer.js";
import { lostTotals, type LostTotals } from "./lost-totals.js";
import {
  createDatasetJoins,
  type DatasetJoins,
  type JoinState,
} from "./dataset-joins.js";
import {
  fieldsNamed,
  listGroups,
  listReader,
  type ListWays,
  type MeasureGroups,
  mixedLists,
  narrowedBy,
  sharedLists,
  type SharedLists,
  WorkBudget,
  WorkSpent,
} from "./shared-lists.js";
import {
  isOneDatasetsDimension,
  type NodeAttrs,
  nodeAttrs,
  type RelationshipAnswer,
} from "./catalog-shapes.js";
import {
  confirmRunsInForce,
  readRunsInForce,
  readRunsInForceOnce,
  type RunsInForce,
} from "./lineage-flags.js";
import { cutToSummary } from "./metric-links.js";
import { describedMetricTexts, metricText } from "./metric-text.js";
import { namesFor } from "./catalog-names.js";
import { nameRefusal } from "./lineage-untagged.js";
import { visibleDatasets } from "./visibility.js";
import type { RateLimiter } from "./rate-limit.js";
import {
  boundedCache,
  COMPILED_SQL_TTL_MS,
  compileDigest,
  compiledHere,
  compiledSqlCache,
  compiledSqlDay,
  compiledSqlHorizon,
  compiledSqlKey,
  hasCalendarBound,
  hasIntradayBound,
  type CompiledSql,
  type KeptSql,
  utcDayOf,
} from "./compiled-sql.js";
import {
  answerRecorder,
  maskSetOf,
  persistAnswer,
  queryAnswerCache,
  queryAnswerKey,
  type QueryAnswerCache,
  servedGeneration,
  settleAnswer,
} from "./query-answers.js";
import type { KeptAnswerStore, StoredRowsParts } from "./kept-answer-store.js";

/** Keys kept as ones whose compiled SQL never runs as SQL, the oldest out first. */
const AQL_ONLY_KEYS = 10_000;

/** Where a dataset's attributes (its AML tags and template) come from. */
export interface DatasetCatalog {
  /** Every dataset the api serves, in no particular order. */
  names(): string[];
  semanticSourceDigest?: string;
  /** A dataset's own compile digest (compiled-sql.ts, compileDigest). */
  datasetDigest?(dataset: string): string | undefined;
  fixedCalendarSource?: boolean;
  /** Whether a `model.dimension` is declared `type: 'text'` (compiled-sql.ts). */
  textField?(field: string): boolean;
  rowRules?(dataset: string): readonly RowRule[];
  rowJoins?(dataset: string): readonly RowJoin[];
  /** Built documentation only; never used to authorize a request. */
  metricDocumentation?(
    dataset: string,
    metric: string,
  ): MetricDocumentation | null;
  /** The attributes the policies read, or null when no such dataset exists. */
  attributes(dataset: string): Promise<Record<string, AttributeValue> | null>;
}

export type QueryDeps = {
  pool: Pool;
  results: QueryResultStore;
  catalog: DatasetCatalog;
  authorizer: Authorizer;
  engine: SemanticEngine;
  audit: AuditLog;
  logger?: Logger;
  evidence?: QueryEvidence;
  limiter: RateLimiter;
  /**
   * Counts what a signed-in person's own browser asks through the query route
   * (pageQuestioner). Absent, those questions stay on `limiter`.
   */
  pageQuestions?: Pick<RateLimiter, "take">;
  /** PUBLIC_BASE_URL, for the link an answer carries. */
  publicBaseUrl: URL;
  /** What the project serves; the answer's link follows it. */
  ui: Ui;
  /** The HMAC key of sha256 masks, from AUTH_SECRET; without it they refuse. */
  maskingKey?: Buffer;
  /**
   * Where tag policies come from, for tests. By default a query masks by the
   * catalog's policy_tag nodes as its tag catalog read them, in the snapshot
   * of its digest.
   */
  tagPolicies?: TagPolicies;
  /** Governed queries' compiled SQL; one per service by default. */
  compiledSql?: CompiledSql;
  /** Answers as anfra sent them, before masking; one per service by default. */
  queryAnswers?: QueryAnswerCache;
  /** The reads of answers anfra is running, to join; one per service by default. */
  answerFlights?: AnswerFlights;
  /**
   * Answers kept in Postgres across a restart, masked for a mask set that
   * unmasks no tag; none by default.
   */
  keptAnswers?: KeptAnswerStore;
  /** The clock the compiled SQL's UTC day is read from. */
  now?: () => number;
  /**
   * Overrides a whole browser answer's bounds in serialized bytes, each and
   * together; for tests that prove the fallback to pages.
   */
  wholeAnswerBytes?: { each: number; together: number };
};

export type QueryInput = {
  dataset: string;
  aql: string;
  limit?: number;
  page_size?: number;
  sort?: string;
  input?: QueryTransforms;
};
export const queryHash = (aql: string, input?: QueryTransforms) =>
  input === undefined
    ? sha256(aql)
    : createHash("sha256")
        // No UTF-8 encoded AQL can start with this byte.
        .update(new Uint8Array([0xff]))
        .update(JSON.stringify([aql, input]))
        .digest("hex");
export type PageInput = { cursor?: string; page_size?: number; sort?: string };
export type QueryPage<Id extends string | null = string> = {
  result_id: Id;
  total_rows: number;
  next_cursor: string | null;
  columns: QueryColumn[];
  result: QueryResult["result"];
  /** Output columns masked for this caller, one entry per masked tag. */
  masked_fields?: MaskedField[];
};
type StoredColumn = ResultColumn & {
  query_column: QueryColumn;
  masked_fields?: MaskedField[];
  /** Policy tags the column shows in the clear, rechecked on every read. */
  unmasked_tags?: string[];
};
const RESULT_MAX_BYTES = 256 * 1024 * 1024;

/** Something an agent should know about an answer it did get. */
export type QueryWarning =
  | { code: "warnings_incomplete" | "warnings_not_checked"; suggestion: string }
  | {
      code: "filter_not_applied" | "breakdown_not_applied";
      field: string;
      metric: string;
      suggestion: string;
    }
  | {
      code: "filter_applied_through_relationship";
      field: string;
      metric: string;
      /** The relationship at the fan-out, as AML writes it. */
      relationship: string;
      message: string;
      suggestion: string;
    }
  | {
      code: "repeated_total";
      message: string;
      /** The measure column whose value repeats. */
      field: string;
      /** The value that repeats; the caller already holds it in the answer. */
      value: string | number | boolean;
      rule: string;
      suggestion: string;
    };

/**
 * What the api answers to a query. The SQL that ran stays in the service, in
 * the audit log as sql_hash; the answer carries only the hash.
 */
export type QueryAnswer<Id extends string | null = string> = Omit<
  QueryResult,
  "sql"
> &
  QueryPage<Id> & {
    /** The id `explain query:<id>` accepts: the audit id of this query. */
    request_id: string;
    csv_status?: "pending";
    sql_hash: string;
    /** The catalog page that reruns the query, or null past MAX_LINK characters. */
    link: string | null;
    /** The dataset the link names, for a frontend that builds its own. */
    link_target: LinkTarget;
    warnings: QueryWarning[];
  };

type QueryOptions = NonNullable<Parameters<QueryService["queryDataset"]>[2]>;

/** Runs one anfra call when the caller's gate admits it, holding it until it settles. */
export type AnfraGate = <T>(
  call: () => Promise<T>,
  deadline?: AbortSignal,
) => Promise<T>;
function requireStoredAnswer(
  answer: QueryAnswer<string | null>,
): asserts answer is QueryAnswer {
  if (answer.result_id === null)
    throw new Error("A stored query requires a result ID");
}

export interface QueryService {
  readonly weekStarts: string;
  /**
   * Whether row rules scope the dataset, so its queries must be plain
   * filtered selects the row-plan verifier can prove. Without it a caller
   * sends its usual query, which the verifier refuses: it fails closed.
   */
  rowRuled?(dataset: string): boolean;
  /**
   * Reads the tag catalogs of `datasets`, or of the datasets whose catalogs
   * are kept, under today's runs in force into the cache every query's
   * masking reads them from, as a reader's first query would: a kept catalog
   * that still holds costs one check. It decides nothing about any reader.
   * How many it read. It tries every dataset, then rejects if any read
   * failed, so a keeper backs off; that dataset's next reader reads it.
   */
  warmTagCatalogs?(datasets?: readonly string[]): Promise<number>;
  /**
   * Which metrics a page read leaves out for this reader before it plans
   * (`withheldMetric`): `withheld` answers a metric's refusal, or null. Its
   * tag decisions are made once for the read; `adopt` hands them to the
   * read's queries once its receipt is open, so Cerbos decides each tag once.
   */
  metricWithholding?(principal: Principal): {
    withheld(dataset: string, metric: string): Promise<ServiceError | null>;
    /**
     * Writes one audit row per dataset and tag for the metrics `withheld`
     * refused so far, as a query refused for its masking writes one: the read
     * asks for none of them, so no query would. A failed audit throws.
     */
    record(requestId: string): Promise<void>;
    adopt(prepaid: PrepaidRead): void;
  };
  /**
   * Which of these fields, `model.field`, do not reach which of these metrics:
   * what `filter_not_applied` says of a query (`filterReaches`), for a page's
   * figures, whose own queries put a metric under `where` and cannot be
   * checked. A field that only picks days (`picksDays`) does not reach either.
   * A pair it cannot decide is left out. So a metric that lists, ranks or shares
   * out rows is never said to miss a field, only to pick days by one: how a page's
   * blocks split a figure is not known here. `named` is false for a field this
   * reader sees masked, and for every field when that cannot be decided:
   * the caller then says that something is missed and not what. `hidden` is
   * AML's flag on the metric. The caller has already decided which metrics the
   * reader may see.
   */
  fieldsMissed?(
    principal: Principal,
    dataset: string,
    metrics: readonly string[],
    fields: readonly string[],
    signal: AbortSignal,
  ): Promise<
    { metric: string; field: string; named: boolean; hidden: boolean }[]
  >;
  /**
   * Sorts measures of one dataset into the groups anfra answers right in one
   * query under filters on `fields` and the dataset's row rules
   * (shared-lists.ts). A measure whose joins cannot be read is a group of its
   * own.
   */
  measureGroups?: MeasureGroups;
  /**
   * Whether this reader may see a dataset metric's own value, decided as a
   * query of the metric is, without running one (`metricReading`). The caller
   * has already decided that the reader may query the dataset.
   */
  metricReading?(
    principal: Principal,
    dataset: string,
    metric: string,
  ): Promise<MetricReading>;
  /**
   * Reads the definitions of `datasets` from anfra, as each one's first query
   * would, unless they are kept for the latest passed catalog sync. Without
   * datasets, those of the last call that named some. It stops at the first
   * anfra does not answer. How many of them it found kept or read.
   */
  warmDefinitions?(datasets?: readonly string[]): Promise<number>;
  /** Drops every kept definition: anfra restarted, and may serve others. */
  forgetDefinitions?(): void;
  /** Ends every read of definitions ahead, the one in flight too, for good. */
  stopWarmingDefinitions?(): void;
  /**
   * The definitions of a dataset as anfra shows them, hidden fields too, or
   * undefined when it cannot be asked. It decides nothing about any reader:
   * the caller has already let this one read the dataset's catalog.
   */
  definitionOf?(
    dataset: string,
    signal: AbortSignal,
  ): Promise<ShowDataset | undefined>;
  readQueryPage(
    principal: Principal,
    id: string,
    input: PageInput,
    options?: {
      responseSignal?: AbortSignal;
      refreshPrincipal?: () => Promise<Principal | undefined>;
      answerMaxBytes?: number;
      answerEnvelopeBytes?: number;
      prepareAnswer?: (
        answer: QueryPage,
        signal?: AbortSignal,
      ) => (() => void) | Promise<() => void>;
    },
  ): Promise<QueryPage>;
  downloadQueryResult(
    principal: Principal,
    id: string,
    options?: {
      signal?: AbortSignal;
      refreshPrincipal?: () => Promise<Principal | undefined>;
    },
  ): Promise<AsyncIterable<Uint8Array>>;
  responseContext(
    principal: Principal,
    requestId?: string,
    item?: { input?: QueryInput; rpcId?: string | number },
  ): object;
  describeDataset(principal: Principal, name: string): Promise<ShowDataset>;
  /**
   * The query for a caller that reads the answer it is given and nothing
   * after it: a complete answer that fits one page comes back with a null
   * result_id and next_cursor, and nothing is written to the result store.
   * A larger answer, a sorted one, or a page export's is stored as
   * queryDataset stores it. Access, masking, evidence and audit are the same.
   */
  queryPageDataset?(
    principal: Principal,
    input: QueryInput,
    options: QueryOptions,
  ): Promise<QueryAnswer<string | null>>;
  /**
   * Why an audit insert of this prepaid read failed, once one has. Its rows
   * go out together, so one failed insert refuses the whole read.
   */
  readAuditFailure?(prepaid: PrepaidRead): Error | undefined;
  queryDataset(
    principal: Principal,
    input: QueryInput,
    options?: {
      /** Parent request ID; the query keeps its own execution ID. */
      requestId?: string;
      responseSignal?: AbortSignal;
      answerMaxBytes?: number;
      answerEnvelopeBytes?: number;
      prepareAnswer?: (
        answer: QueryAnswer,
        heldSignal?: AbortSignal,
      ) => (() => void) | Promise<() => void>;
      /**
       * The alert service's own `mb_source_<digest>` metric. Only that exact
       * name may appear in the AQL; any other `mb_source_` name is refused.
       */
      sourceCheck?: string;
      /**
       * Called with the answer's masking decision once it is decided, and with
       * a reader of the masked tags behind one of its outputs
       * (QueryMasking.behind).
       */
      onMasking?: (
        decision: StoredMasking | null,
        behind: (output: string) => readonly string[] | undefined,
      ) => void;
      /**
       * The number whose rows this query lists, for its audit rows. From the
       * rows service only (metric-rows.ts).
       */
      rowsBehind?: NonNullable<AuditEvent["rowsBehind"]>;
      /**
       * The measures of the AQL, `<label>: <expression>`, copied from a
       * metric's definition in git: they may compute where a caller's own text
       * may not. From the rows service only (metric-rows.ts).
       */
      fromGit?: readonly string[];
      /**
       * What the stored rows come to, read once they are stored, for the
       * caller of this query alone. Not read where the value came masked: its
       * stand-in is no number. From the rows service only.
       */
      tally?: {
        value: string;
        key: string;
        /** Which rows add nothing and are never stored (row-sieve.ts). */
        leaveOut: LeaveOut;
        read: (tally: ResultTally, left: LeftOut) => void;
      };
      /**
       * Which of the answer's rows to keep, asked once its header is decided:
       * the rows are the reader's own, after the row rules and the masks, and
       * the others are never paged or stored. The caller takes the ones it
       * keeps as they pass: they are counted for the audit, and the answer
       * itself holds no row and is not stored. `decided` is what the reader's
       * masking came to, null in a catalog without tags. From the search by
       * name only (search-names.ts), through queryPageDataset.
       */
      keepRows?: (
        fields: readonly string[],
        decided: StoredMasking | null,
      ) => (row: readonly (string | boolean | null)[]) => boolean;
      /**
       * From the query route alone (rest/query.ts), for every caller of it:
       * the question may draw on a browser's own count (pageQuestioner).
       */
      overRest?: true;
      /** From prepayRead: the caller already paid this query's token. */
      prepaid?: PrepaidRead;
      /**
       * Given with `prepaid`, the query does not wait for its result row to
       * be written: it hands the write's commit to this callback and returns
       * the answer. The caller then sends nothing of the answer before that
       * promise resolves, and refuses the whole read if it rejects (rule 5).
       * A page read passes it, so its lanes go on to the next query while the
       * rows of several queries are written in one insert.
       */
      okWritten?: (written: Promise<void>) => void;
      /**
       * Admits each anfra call this query makes, a compile or a run. A page
       * read passes one gate for all its queries, so anfra works on a few of
       * them at a time, top of the page first, while the answers anfra need
       * not touch run on wider lanes.
       */
      anfraGate?: AnfraGate;
      /**
       * Where a page puts this query: its position, which goes to anfra
       * first among the reader's own, and the page read it belongs to.
       */
      place?: { rank?: number; read?: string };
      /**
       * A page export's alert read, under the alert's pinned source receipt
       * and reference date rather than the page's pinned periods. Honoured
       * only with `sourceCheck`. A server-planned waterfall query uses its
       * own exact scalar and date grant, and what the page says of its
       * entity runs as the export's own whole query (`entityReads`): neither
       * is honoured without its grant. Every other read of a page export principal
       * carries the export's pinned periods.
       */
      boundByExport?:
        "alert_receipt" | "entity" | { waterfall: readonly string[] };
      /**
       * From visibleEntityKeys only: a row-scope check of which entity keys a
       * principal may see, in any period. Honoured once, for the principal,
       * dataset and query it was minted for.
       */
      rowScopeCheck?: RowScopeCheck;
      /**
       * The caller takes a total from whichever row has it, as a metric's page
       * does, so a row that lacks one misleads nobody (lost-totals.ts).
       */
      totalsFromAnyRow?: true;
      /**
       * A page read's answer: once its rows are read, proved, decided,
       * audited and masked, it is answered with its first page while the
       * stored result is published in the background, as an MCP query's is
       * (decisions/semantic.md). A later page or CSV request waits for that
       * publication. A signed-in reader's only: never an anonymous one's or a
       * page export's.
       */
      publishInBackground?: boolean;
      /**
       * A page read's writer slots: the query takes one before it opens a
       * result writer and gives it back once the writer holds no result
       * connection, its background publication settled.
       */
      resultWriters?: ResultWriterSlots;
    },
  ): Promise<QueryAnswer>;
}

/** Past this a URL is not safe to hand to a browser or a proxy (decisions/catalog.md). */
const MAX_LINK = 2048;

type DatasetAction =
  "describe" | "query" | "read_query_result" | "download_query_result";

const auditError = (error: unknown) =>
  error instanceof AnfraQueueTimeout
    ? error.cancelled
      ? "engine_queue_cancelled"
      : "engine_queue_timeout"
    : error instanceof ServiceError || error instanceof QueryEvidenceUnavailable
      ? error.code
      : "engine_error";

/**
 * Query-bucket tokens paid for a read that runs several queries, one per
 * dataset batch. openPrepaidRead mints one for the rows behind a number, goals
 * and pages, and openReservedRead for an alert preview
 * (docs/security/threat_model.md, B2); queryDataset skips its own count for a
 * receipt it minted for the same principal, and still decides, masks and
 * audits every query.
 */
export type PrepaidRead = { readonly kind: "prepaid_read" };
type Prepaid = {
  principal: Principal;
  limiter: RateLimiter;
  /** The read's opening token covers its first batch, or all of a whole read's. */
  credit: number;
  /** The bucket the read's tokens come from. */
  bucket: "query" | "browser_read" | "alert_preview";
  /** Each batch's payment, held from the moment it starts so concurrent first queries share one. */
  paid: Map<string, Promise<void>>;
};
const prepaidReads = new WeakMap<object, Prepaid>();

async function takeToken(
  limiter: RateLimiter,
  principal: Principal,
  bucket: Prepaid["bucket"] = "query",
) {
  let taken: Awaited<ReturnType<RateLimiter["take"]>>;
  try {
    taken =
      bucket === "browser_read"
        ? await limiter.take(
            principal,
            bucket,
            principal.prefetch && "prefetch",
          )
        : await limiter.take(principal, bucket, "dataset_query");
  } catch (cause) {
    throw unavailable(cause);
  }
  if (!taken.allowed)
    throw new ServiceError(
      429,
      "rate_limited",
      `Rate limited. Retry after ${String(taken.retryAfter)} s.`,
      taken.retryAfter,
    );
}

/**
 * A signed-in person reading through a browser session: their page and
 * goals reads draw on the browser bucket. An API key, an OAuth token (MCP,
 * `mb`), a service account and an anonymous visitor keep paying the query
 * bucket. An impersonated read is a browser read too, counted for the
 * person it reads as.
 */
export const readsInBrowser = (principal: Principal) =>
  principal.kind === "person" &&
  principal.via === "browser" &&
  principal.connection?.kind === "session";

/**
 * Whose count a question of the query route draws on when it is a signed-in
 * person's own browser asking: the person, under a name of its own in the
 * ordinary bucket, as their record reads have (records.ts). Undefined for
 * every other caller, who pays the query bucket: an API key, an OAuth token
 * (MCP, `mb`), a service account, a visitor, a guest, a page export and an app's read.
 * Only what the credential proved decides, never a header or a field of the
 * request. An impersonated question counts for the person it reads as.
 */
export const pageQuestioner = (principal: Principal): Principal | undefined =>
  readsInBrowser(principal) &&
  principal.page_export === undefined &&
  principal.app_read === undefined &&
  principal.alert_test === undefined &&
  principal.guest === undefined
    ? { ...principal, id: `questions:${principal.id}` }
    : undefined;

/**
 * Takes the read's opening token and returns the receipt its batches draw
 * on. The opening token pays the first batch, and each further batch draws
 * one more, from the browser bucket for a browser session's read and the
 * query bucket for any other. `whole` is a page read's: its queries are
 * capped before any runs, at 40 or at 120 where figures that cannot share one
 * are split, so a browser session's one token pays all its batches. A goals read runs up to 120 queries over as many batches,
 * so it pays by batch in either bucket.
 */
export async function openPrepaidRead(
  limiter: RateLimiter,
  principal: Principal,
  whole = false,
): Promise<PrepaidRead> {
  const bucket = readsInBrowser(principal) ? "browser_read" : "query";
  await takeToken(limiter, principal, bucket);
  const receipt = Object.freeze({ kind: "prepaid_read" as const });
  prepaidReads.set(receipt, {
    principal,
    limiter,
    credit: bucket === "browser_read" && whole ? Number.POSITIVE_INFINITY : 1,
    bucket,
    paid: new Map(),
  });
  return receipt;
}

/**
 * Pays for one batch of the read, once per key: the opening token for the
 * first batch, one more token for each batch after it.
 */
export async function payPrepaidBatch(
  receipt: PrepaidRead,
  principal: Principal,
  batch: string,
): Promise<void> {
  const state = prepaidReads.get(receipt);
  if (state?.principal !== principal)
    throw new Error("Prepaid read does not belong to this principal");
  const pending = state.paid.get(batch);
  // A query that arrives while the batch's token is in flight waits for that
  // payment and never runs before it clears; it does not take a token of its own.
  if (pending) return pending;
  if (state.credit > 0) {
    state.credit -= 1;
    state.paid.set(batch, Promise.resolve());
    return;
  }
  const payment = takeToken(state.limiter, principal, state.bucket);
  state.paid.set(batch, payment);
  try {
    await payment;
  } catch (error) {
    // An unpaid batch is charged again by the next query that needs it.
    if (state.paid.get(batch) === payment) state.paid.delete(batch);
    throw error;
  }
}

/** The query a reserved read's queries run through, for its principal. */
export type ReservedQuery = NonNullable<QueryService["queryPageDataset"]>;

/**
 * Reserves a read's whole cost before any of its queries runs: `cost` tokens
 * in one take, or none and a 429 that names the cost, so a read is never
 * refused partway after spending. An alert preview's read only
 * (alert-preview.ts, through main.ts). A browser session reserves from its
 * alert_preview bucket; every other caller (an API key, a service account,
 * OAuth for `mb` and MCP) from its own query bucket, so a credential outside
 * the browser reads no more than its query limit. The receipt stays in this
 * module: the caller gets a query bound to it, which runs without a token of
 * its own for this principal alone (another principal pays as usual), and
 * every query is still decided by Cerbos, masked and audited.
 */
export async function openReservedRead(
  limiter: RateLimiter,
  principal: Principal,
  cost: { tokens: number; field: string; rule: string; suggestion: string },
  queries: Pick<QueryService, "queryDataset" | "queryPageDataset">,
): Promise<ReservedQuery> {
  const bucket = readsInBrowser(principal) ? "alert_preview" : "query";
  let taken: Awaited<ReturnType<NonNullable<RateLimiter["reserve"]>>>;
  try {
    if (limiter.reserve === undefined)
      throw new Error("this limiter cannot reserve");
    taken = await limiter.reserve(principal, bucket, cost.tokens);
  } catch (cause) {
    throw unavailable(cause);
  }
  if (!taken.allowed)
    throw new ServiceError(
      429,
      "rate_limited",
      `Rate limited. Retry after ${String(taken.retryAfter)} s.`,
      taken.retryAfter,
      {
        field: cost.field,
        value: cost.tokens,
        rule: cost.rule,
        suggestion: cost.suggestion,
      },
    );
  const receipt = Object.freeze({ kind: "prepaid_read" as const });
  prepaidReads.set(receipt, {
    principal,
    limiter,
    credit: Number.POSITIVE_INFINITY,
    bucket,
    paid: new Map(),
  });
  const query = queries.queryPageDataset ?? queries.queryDataset;
  return (asked, input, options) =>
    query(asked, input, { ...options, prepaid: receipt });
}

// Five seconds allows startup congestion; 256 KiB/s bounds a stalled reader's share.
export const QUERY_SEND_GRACE_MS = 5000;
export const QUERY_MINIMUM_SEND_BYTES_PER_SECOND = 256 * 1024;
const ANSWER_SHARE = QUERY_ANSWER_BYTES_HELD / 2;

type WholeCell = string | boolean | null;
// A signed-in browser read's whole answer is sent in the read, not paged
// from its stored result, since the browser reads every page of it at once
// (decisions/semantic.md). Each at most what one principal's held-answer
// share admits, in serialized bytes; together at most a quarter of the heap
// the api's sizing gives kept answers, and never less than one. Past either,
// the answer is paged as before.
const WHOLE_ANSWER_MAX_BYTES = ANSWER_SHARE / 2;
const WHOLE_ANSWERS_BYTES = Math.max(
  WHOLE_ANSWER_MAX_BYTES,
  // Rows take about ANSWER_HEAP_EXPANSION times their serialized bytes on
  // the heap, which is what the kept answers' sizing counts.
  Math.floor(ANSWER_CACHE_BYTES / 4 / ANSWER_HEAP_EXPANSION),
);
/** Serialized bytes of whole answers being gathered now, for tests. */
export const wholeAnswersHeld = () => wholeAnswersBytes;
let wholeAnswersBytes = 0;
function wholeAnswer(
  bounds = { each: WHOLE_ANSWER_MAX_BYTES, together: WHOLE_ANSWERS_BYTES },
) {
  let rows: WholeCell[][] | undefined = [];
  let bytes = 0;
  const release = () => {
    wholeAnswersBytes -= bytes;
    bytes = 0;
    rows = undefined;
  };
  return {
    /** Keeps the batch, or gives the whole answer up past either bound. */
    add(batch: readonly (readonly WholeCell[])[]) {
      if (rows === undefined) return;
      let added = 0;
      for (const row of batch)
        added += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (
        bytes + added > bounds.each ||
        wholeAnswersBytes + added > bounds.together
      ) {
        release();
        return;
      }
      wholeAnswersBytes += added;
      bytes += added;
      for (const row of batch) rows.push([...row]);
    },
    /** Every row, or undefined once given up or released. */
    get rows(): WholeCell[][] | undefined {
      return rows;
    },
    release,
  };
}
export const QUERY_BUDGET_RETRY_SECONDS = Math.ceil(
  QUERY_SEND_GRACE_MS / 1000 +
    ANSWER_SHARE / 2 / QUERY_MINIMUM_SEND_BYTES_PER_SECOND,
);
let smallAnswerBytes = 0;
let answerBytes = 0;
export const queryAnswerBytesInFlight = () => answerBytes + smallAnswerBytes;

export class AnswerBudgetFull extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number,
    readonly batch: boolean,
    readonly page: boolean = false,
  ) {
    super("Completed answer does not fit the send budget");
    this.name = "AnswerBudgetFull";
  }
}
const principalBytes = new Map<string, number>();
const principalSmallBytes = new Map<string, number>();
const answers = new WeakMap<
  object,
  {
    principal: string;
    sizing?: WeakRef<Pick<QueryAnswer, "result">>;
    page?: boolean;
    mcp?: boolean;
    bytes?: number;
    rowBytes?: number;
    fixedBytes?: number;
    dropped: (code: ServiceCode) => Promise<void>;
  }
>();
export function bufferQueryAnswer(
  answer: object | object[],
  bytes: number,
  signal?: AbortSignal,
): () => void {
  const owners = [answer].flat().map((context) => {
    const owner = answers.get(context);
    if (!owner) throw new Error("Query answer has no audit context");
    return owner;
  });
  const owner = owners[0];
  if (!owner) throw new Error("Query answer has no audit context");
  if (!Array.isArray(answer)) owner.bytes = bytes;
  if (bytes * 2 > ANSWER_SHARE) {
    let rowBytes = 0;
    let fixedBytes = 0;
    for (const item of owners) {
      if (item.rowBytes === undefined) {
        const result = item.sizing?.deref();
        if (result) {
          let contentBytes = 0;
          item.rowBytes = 1;
          for (const row of result.result.records) {
            const wire = JSON.stringify(row);
            const size =
              Buffer.byteLength(wire) +
              1 +
              (item.mcp ? Buffer.byteLength(JSON.stringify(wire)) + 1 : 0);
            contentBytes += size;
            item.rowBytes = Math.max(item.rowBytes, size);
          }
          item.fixedBytes = Math.max(0, (item.bytes ?? bytes) - contentBytes);
        }
      }
      rowBytes += item.rowBytes ?? 1;
      fixedBytes += item.fixedBytes ?? item.bytes ?? bytes;
    }
    const available = ANSWER_SHARE / 2 - fixedBytes - 1024;
    const limit = Math.max(1, Math.floor(available / Math.max(1, rowBytes)));
    throw new AnswerBudgetFull(
      bytes,
      limit,
      Array.isArray(answer),
      owners.every((item) => item.page),
    );
  }
  if (!signal || signal.aborted) {
    const release = () => undefined;
    answers.set(release, owner);
    return release;
  }
  const smallHeld = principalSmallBytes.get(owner.principal) ?? 0;
  const small =
    bytes * 2 <= 64 * 1024 &&
    smallAnswerBytes + bytes * 2 <= 2 * 1024 * 1024 &&
    smallHeld + bytes * 2 <= 256 * 1024;
  bytes *= 2; // Held Buffer copies measured <= 1.28x; allow 2x.
  const held = principalBytes.get(owner.principal) ?? 0;
  if (
    !small &&
    (answerBytes + bytes > QUERY_ANSWER_BYTES_HELD ||
      held + bytes > ANSWER_SHARE)
  ) {
    throw new AnswerBudgetFull(bytes / 2, 1, false, owner.page);
  }
  if (small) {
    smallAnswerBytes += bytes;
    principalSmallBytes.set(owner.principal, smallHeld + bytes);
  } else {
    answerBytes += bytes;
    principalBytes.set(owner.principal, held + bytes);
  }
  let active = true;
  const release = () => {
    if (!active) return;
    active = false;
    signal.removeEventListener("abort", release);
    if (small) smallAnswerBytes -= bytes;
    else answerBytes -= bytes;
    const pool = small ? principalSmallBytes : principalBytes;
    const remaining = (pool.get(owner.principal) ?? 0) - bytes;
    if (remaining === 0) pool.delete(owner.principal);
    else pool.set(owner.principal, remaining);
  };
  signal.addEventListener("abort", release, { once: true });
  answers.set(release, owner);
  return release;
}
export async function refuseQueryAnswers(
  contexts: object[],
  failure: AnswerBudgetFull,
  signal?: AbortSignal,
): Promise<ServiceError> {
  const refusal = engineFailure(failure);
  try {
    const owners = contexts.map((context) => {
      const owner = answers.get(context);
      if (!owner) throw new Error("Query answer has no audit context");
      return owner;
    });
    await Promise.all(
      [...new Set(owners)].map((owner) => owner.dropped(refusal.code)),
    );
  } catch (error) {
    if (!(error instanceof AuditUnavailable)) throw error;
    if (signal?.aborted) throw error.cause;
    throw unavailable(error);
  }
  return refusal;
}

const WARNING_BUDGET_MS = 300;
const UNCHECKED_QUERY =
  /\b(with_relationships|relationships|of_all|of_all_except|select|where)\b/;
const incompleteWarnings = (): QueryWarning => ({
  code: "warnings_incomplete",
  suggestion:
    "Repeat the query to receive warning decisions once the dataset's definitions and relationships are read.",
});
const notChecked = (what: string): QueryWarning => ({
  code: "warnings_not_checked",
  suggestion: `${what} Repeating will not help. Silence here says nothing about whether every field applied.`,
});
export const WARNING_PLAN_MAX_CHARS = 64 * 1024;

/** Scan each character once; unfinished quotes and comments consume the rest. */
function scanWarningText(text: string) {
  const filters = new Set<string>(),
    breakdowns = new Set<string>();
  const measureRanges: [number, number][] = [];
  const rootFrame = { kind: "", root: false, start: 0 };
  const stack = [rootFrame];
  const masked: string[] = [];
  const literals: [number, number][] = [];
  const word = /\w+(?:\.\w+)?/y;
  const date = /@[0-9][0-9TtWwZz:.+\-]*/y;
  const freshFilter = () => ({
    fields: new Set<string>(),
    pending: false,
    unknown: false,
  });
  let filter: ReturnType<typeof freshFilter> | undefined;
  let at = 0,
    copied = 0,
    previous = "",
    unfinished = false,
    uncertain = false,
    explores = 0;
  const finishFilter = () => {
    if (!filter) return;
    const checked =
      !filter.unknown && !filter.pending && filter.fields.size === 1;
    uncertain ||= !checked;
  };
  const finish = (frame: typeof rootFrame, end: number) => {
    if (!frame.root) return;
    if (frame.kind === "filters") finishFilter();
    if (frame.kind === "measures") measureRanges.push([frame.start, end]);
  };
  while (at < text.length) {
    const start = at,
      character = text[at];
    const frame = stack.at(-1) ?? rootFrame;
    const comment = text.startsWith("//", at) || text.startsWith("/*", at);
    if (filter?.pending && !comment && character?.trim()) {
      filter.unknown ||= character !== "(" && character !== ":";
      filter.pending = false;
    }
    if (character === "'" || character === '"' || comment) {
      if (text.startsWith("//", at)) {
        const end = text.indexOf("\n", at + 2);
        at = end < 0 ? text.length : end;
      } else if (text.startsWith("/*", at)) {
        const end = text.indexOf("*/", at + 2);
        at = end < 0 ? text.length : end + 2;
      } else {
        unfinished = true;
        at++;
        while (at < text.length) {
          if (text[at] === "\\") at += 2;
          else if (text[at++] === character) {
            unfinished = false;
            break;
          }
        }
        at = Math.min(at, text.length);
        literals.push([start, at]);
      }
      masked.push(text.slice(copied, start), " ".repeat(at - start));
      copied = at;
      continue;
    }
    date.lastIndex = word.lastIndex = at;
    const token = date.exec(text)?.[0] ?? word.exec(text)?.[0];
    if (token) {
      at += token.length;
      if (/^[a-zA-Z_]\w*\.[a-zA-Z_]\w*$/.test(token)) {
        if (filter) {
          filter.fields.add(token);
          filters.add(token);
        }
        if (frame.kind === "dimensions") breakdowns.add(token);
      } else if (
        filter &&
        !/^(and|or|not|in|is|null|true|false|like|ilike|matches)$/.test(
          token,
        ) &&
        !token.startsWith("@") &&
        Number.isNaN(Number(token))
      )
        filter.pending = true;
      if (token === "explore") explores++;
      previous = token;
      continue;
    }
    at++;
    if (character === "." && frame.kind) uncertain = true;
    if (character !== undefined && "([{".includes(character)) {
      const root =
        frame.kind === "" &&
        character === "{" &&
        ["filters", "dimensions", "measures"].includes(previous);
      if (root && previous === "filters") filter = freshFilter();
      stack.push({ kind: root ? previous : frame.kind, root, start: at });
    } else if (
      character !== undefined &&
      ")]}".includes(character) &&
      stack.length > 1
    ) {
      finish(frame, start);
      if (frame.root && frame.kind === "filters") filter = undefined;
      stack.pop();
    } else if (character === "," && frame.root) {
      finish(frame, start);
      if (filter) filter = freshFilter();
      frame.start = at;
    }
    if (character?.trim()) previous = "";
  }
  for (const frame of stack) finish(frame, text.length);
  masked.push(text.slice(copied));
  const source = masked.join("");
  return {
    source,
    literals,
    filters,
    breakdowns,
    explores,
    uncertain,
    unfinished,
    measures: measureRanges
      .map(([start, end]) => source.slice(start, end).trim())
      .filter(Boolean),
    measureRanges,
  };
}

export function warningPlan(aql: string, input?: QueryTransforms) {
  const fields = input ? fieldFilters(input).map(({ filter }) => filter) : [];
  // One clause each: an `or` over several fields is one the scan cannot check.
  const clauses = (input?.filters ?? []).map((filter) => [
    ...new Set(
      fieldFilters({ filters: [filter] }).map((each) => each.filter.field),
    ),
  ]);
  const filters = [
    ...(input?.conditions.map((c) => c.expr) ?? []),
    ...clauses.map((names) => names.join(" or ")),
  ];
  const tooLong =
    aql.length +
      (input?.conditions.reduce((n, c) => n + c.expr.length, 0) ?? 0) +
      fields.reduce((n, f) => n + f.field.length, 0) >
    WARNING_PLAN_MAX_CHARS;
  // Newlines keep each input's line comments from masking the following input.
  const scanned = scanWarningText(
    tooLong ? "" : aql + filters.map((f) => `\nfilters { ${f}\n}`).join(""),
  );
  const unchecked = tooLong
    ? "This query is too long to check (over 64 KiB): neither its filters nor whether its measures may stand in one query."
    : scanned.unfinished
      ? "A quoted string could not be scanned safely."
      : scanned.uncertain || fields.some((f) => f.aggregation)
        ? "A filter clause could not be proved to use isolated fields; its effects are not checked."
        : scanned.breakdowns.size > 1
          ? "Breakdowns with more than one field are not checked."
          : scanned.explores > 1
            ? "Queries with multiple explores are not checked."
            : UNCHECKED_QUERY.test(scanned.source)
              ? "Queries using with_relationships, relationships, of_all, select or where are not checked for filters and breakdowns that miss a metric."
              : undefined;
  return { ...scanned, unchecked };
}

/** Display grain is query context, retained with stored columns for later pages. */
export function queryDateGrains(aql: string): Record<string, CalendarGrain> {
  const grains: Record<string, CalendarGrain> = {};
  const plan = warningPlan(aql);
  if (plan.unfinished || plan.explores !== 1) return grains;
  for (const dimensions of plan.source.matchAll(
    /\bdimensions\s*\{([^{}]*)\}/g,
  )) {
    for (const match of (dimensions[1] ?? "").matchAll(
      /(?:^|,)\s*(?:(\w+)\s*:\s*)?(\w+\.\w+)\s*\|\s*(day|month|year)\(\s*\)/g,
    )) {
      const grain = match[3];
      if (grain === "day" || grain === "month" || grain === "year")
        grains[match[1] ?? match[2] ?? ""] = grain;
    }
  }
  return grains;
}

/**
 * Follow AQL definitions, including model measures. A hidden dataset dimension
 * can be absent from show; then its regrouping cannot be checked safely.
 */
export function metricSources(
  definition: ShowDataset,
  metric: string,
  dimensions?: Map<string, boolean | null>,
) {
  const { fields, models, texts } = definitionSources(definition);
  // A dimension of the relationships is a field, never a definition to follow.
  const has = (name: string) =>
    fields.has(name) || dimensions?.has(name) === true;
  const read = new Set<string>();
  const named = new Set([metric]);
  let regrouped = false,
    overrides = false;
  for (const name of named) {
    const text = dimensions?.has(name) ? NO_DEFINITION : texts(name);
    regrouped ||= text.regroups;
    overrides ||= text.overrides;
    for (const word of text.words) {
      const model = word.split(".")[0] ?? "";
      if (models.has(model)) read.add(model);
      regrouped ||=
        (models.has(model) && word.includes(".") && !has(word)) ||
        (dimensions?.has(word) === true && dimensions.get(word) !== false);
      if (has(word)) named.add(word);
    }
  }
  return { models: read, regrouped: regrouped || overrides, overrides };
}

/** What a definition's text says for metricSources: the words it names, and whether it regroups. */
type DefinitionText = {
  words: readonly string[];
  regroups: boolean;
  overrides: boolean;
};
const NO_DEFINITION: DefinitionText = {
  words: [],
  regroups: false,
  overrides: false,
};

/**
 * A dataset's definitions are replaced, never changed, when anfra shows them
 * again, so the fields they define and each definition's words are read once
 * per definition object, not on every query.
 */
const sourcesOf = new WeakMap<
  ShowDataset,
  {
    fields: Map<string, string | undefined>;
    models: Set<string>;
    texts: (name: string) => DefinitionText;
  }
>();
function definitionSources(definition: ShowDataset) {
  const kept = sourcesOf.get(definition);
  if (kept) return kept;
  const fields = new Map([
    ...(definition.metrics ?? []).map(
      (field) => [field.name, field.definition] as const,
    ),
    ...(definition.models ?? []).flatMap((model) =>
      model.fields.map(
        (field) =>
          [
            `${model.name}.${field.name}`,
            field.role === "measure" ? field.definition : undefined,
          ] as const,
      ),
    ),
  ]);
  const read = new Map<string, DefinitionText>();
  const texts = (name: string) => {
    const known = read.get(name);
    if (known) return known;
    // Filter exclusions do not supply the metric's rows or regroup them.
    const text = scanWarningText(fields.get(name) ?? "").source.replace(
      /\bof_all(?:_except)?\s*\([^()]*\)/g,
      "",
    );
    const found: DefinitionText = {
      words: [...text.matchAll(/\b[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)?\b/g)].map(
        ([word]) => word,
      ),
      regroups: /\bdimensionalize\s*\(/.test(text),
      overrides: /\bwith_relationships\s*\(/.test(text),
    };
    // Only a field the definition holds is kept: the names are its own.
    if (fields.has(name)) read.set(name, found);
    return found;
  };
  const sources = {
    fields,
    models: new Set(definition.models?.map((model) => model.name)),
    texts,
  };
  sourcesOf.set(definition, sources);
  return sources;
}

/**
 * Where a filter on `source` first crosses to the one side of a relationship on
 * its way to `targets`, or null when one target has a path with no such step. A
 * filter flows freely from the one side to the many, where each row has one
 * value. Back across a two-way relationship it can only keep the keys that have
 * a match, so the rows it keeps there are not the rows that matched.
 */
export function fanOutOnPath(
  relationships: RelationshipAnswer[],
  source: string,
  targets: Set<string>,
) {
  const via = new Map<string, RelationshipAnswer | null>([[source, null]]);
  for (const crossFanOut of [false, true]) {
    for (const [model, first] of via)
      for (const relationship of relationships) {
        const { from, to, active, cardinality, direction } = relationship;
        if (!active) continue;
        const onward = from.model === model && direction === "two_way";
        const next =
          to.model === model ? from.model : onward ? to.model : undefined;
        if (next === undefined || via.has(next)) continue;
        const fansOut = to.model !== model && cardinality === "many_to_one";
        if (fansOut && !crossFanOut) continue;
        via.set(next, first ?? (fansOut ? relationship : null));
      }
    if (!crossFanOut && [...targets].some((target) => via.has(target)))
      return null;
  }
  const paths = [...targets]
    .map((target) => via.get(target))
    .filter((path) => path !== undefined);
  const first = paths[0];
  return first && paths.every((path) => path === first) ? first : null;
}

/**
 * The models a filter on `source` reaches through `relationships`: from the
 * one side to the many side always, and back across a two-way relationship and
 * across any one-to-one, whose written direction anfra 0.30.0 does not heed.
 */
export function reachableModels(
  relationships: RelationshipAnswer[],
  source: string,
) {
  const reached = new Set([source]);
  for (const model of reached)
    for (const { from, to, active, direction, cardinality } of relationships) {
      if (!active) continue;
      if (to.model === model) reached.add(from.model);
      else if (
        from.model === model &&
        (direction === "two_way" || cardinality === "one_to_one")
      )
        reached.add(to.model);
    }
  return reached;
}

/** Functions that change a filter context in ways metricLeaves does not model. */
const UNMODELLED_CONTEXT = new Set([
  "of_all_except",
  "keep_grains",
  "dimensionalize",
  "exact_period",
  "period_to_date",
  "trailing_period",
  "relative_period",
  "running_total",
  "running_total_all",
  "by",
  "exclude",
  "keep",
  "previous",
  "time_spine",
]);
const EXCLUDES = new Set(["of_all", "exclude_grains"]);
/** Functions that sum up rows; what each reads is a list only over two models. */
const AGGREGATES = new Set(
  "sum count count_distinct count_if avg min max median".split(" "),
);
/** Operators written as words, which a bracket may follow as it follows a call. */
const INFIX_WORDS = new Set(
  "and or not in is like ilike match matches between".split(" "),
);
/** Functions whose effect on the metric they wrap is read. */
const CONTEXT_CHANGES = new Set([...EXCLUDES, "with_relationships"]);
/** Functions that are no list by what they name: `where` has its own reading. */
const READ_ELSEWHERE = new Set([
  ...CONTEXT_CHANGES,
  "relationship",
  "select",
  "where",
]);
/** Functions that make a list of the fields they name, and of nothing else. */
const LISTS = new Set(["group", "unique"]);
/** Functions of one row: in a condition they read no rows of their own. */
const ROW_FUNCTIONS = new Set([
  "abs",
  "case",
  "cast",
  "ceil",
  "coalesce",
  "concat",
  "date_diff",
  "date_trunc",
  "day",
  "floor",
  "greatest",
  "hour",
  "least",
  "lower",
  "month",
  "nullif",
  "quarter",
  "round",
  "safe_divide",
  "trim",
  "upper",
  "week",
  "year",
]);

/** One model a metric aggregates, and the filter context it is read under. */
export type ReachLeaf = {
  model: string;
  excluded: ReadonlySet<string>;
  relationships: JoinState[];
  /** With the direction a metric wrote for one; the catalog names none. */
  uncatalogued: (UncataloguedJoinState & {
    direction?: RelationshipAnswer["direction"];
  })[];
  /**
   * Read only to pick the rows of other leaves: inside a `where` condition, as
   * max(dates.day) is in `where(dates.day == max(dates.day))`, or as a bare
   * model, as in `orders | group(dates.day) | select(...)`.
   */
  condition: boolean;
  /** The models whose fields conditions around it name; kept for `listing`. */
  narrowed?: ReadonlySet<string>;
};
type ReachContext = Omit<ReachLeaf, "model">;

/**
 * The models `metric` aggregates, read from the definitions anfra showed, or
 * undefined when its definition uses something this reading does not model.
 * A pipe applies to all before it in its bracket or argument, and a function
 * form to its first argument. `where` conditions select a leaf's rows: a field
 * compared there adds no leaf, and what a call or a metric reads there adds one
 * marked `condition`. `of_all` excludes the fields it names unless it keeps filters, and a bare
 * model name is not read; `with_relationships` switches the joins it names, on
 * or off, for what it wraps (`switched`).
 */
export function metricLeaves(
  definition: ShowDataset,
  metric: string,
  relationships: JoinState[],
  uncatalogued: UncataloguedJoinState[] = [],
): ReachLeaf[] | undefined {
  const read = leafReader(
    definition,
    relationships,
    uncatalogued,
    new WorkBudget(FILTERS_WORK),
  ).metric(metric);
  return read.unknown ? undefined : [...read.leaves.values()];
}

/** What a walk found: the leaves, and what it could not read on the way. */
type LeavesFound = {
  leaves: Map<string, ReachLeaf>;
  unknown: boolean;
  /** A join it switches, or part of its text, cannot be read. */
  joinsUnknown: boolean;
  /**
   * The models whose fields it lists rows by, in one condition, a group or any
   * function this reading does not know. anfra joins several through whatever
   * model connects them, so a filter on that one counts too.
   */
  listed: Set<string>;
  /** The models whose fields its conditions compare. */
  compared: Set<string>;
  /**
   * It calls a function this reading does not know, such as `rank`, `window_sum`
   * or `percent_of_total`. That may work a row's number out from the answer's
   * other rows, and a filter that misses the metric still picks those.
   */
  overRows: boolean;
};

/**
 * Whether anfra may end a text or a comment elsewhere than `scanWarningText`
 * does, so what follows could be hidden: at a backslash, a line break or a
 * missing quote in a text, or at a line end the scan does not know. A `$` in a
 * text starts code.
 */
const endsElsewhere = (text: string, literals: readonly [number, number][]) =>
  /\r(?!\n)|[\u2028\u2029]/.test(text) ||
  literals.some(
    ([start, end]) =>
      !/^(?:'[^'\\$\r\n]*'|"[^"\\$\r\n]*")$/.test(text.slice(start, end)),
  );

/**
 * Whether a date in brackets holds a quote or a comment sign, which anfra takes
 * for part of the date. Each stretch is read once, however many open.
 */
const hidesInDate = (text: string) =>
  [...text.matchAll(/@\([^)]*/g)].some(([date]) => /['"]|\/[/*]/.test(date));

/** Brackets deeper than this are not read. */
const MAX_NESTING = 400;

/**
 * Reads the leaves of metrics and of measures as a query writes them. One
 * reader walks each definition once per context, whoever asks for it, and draws
 * the work from the budget. With `listing` a leaf also keeps the models its
 * conditions name.
 */
function leafReader(
  definition: Pick<ShowDataset, "metrics" | "models">,
  relationships: JoinState[],
  uncatalogued: UncataloguedJoinState[],
  budget: WorkBudget,
  listing = false,
) {
  const definitions = new Map([
    ...(definition.metrics ?? []).map(
      (field) => [field.name, field.definition] as const,
    ),
    ...(definition.models ?? []).flatMap((model) =>
      model.fields
        .filter((field) => field.role === "measure")
        .map(
          (field) => [`${model.name}.${field.name}`, field.definition] as const,
        ),
    ),
  ]);
  const models = new Set(definition.models?.map((model) => model.name));
  // Only `listing` asks for it, and it reads every field of the dataset.
  let behind: ReturnType<typeof fieldModels> | undefined;
  const modelsBehind = (field: string) =>
    (behind ??= fieldModels(definition, budget))(field);
  // Leaves are kept once per model and context, and a definition is walked
  // once per context: a metric built from the same ratio twice, many levels
  // deep, would otherwise walk it twice at every level (2^depth).
  const leaves = new Map<string, ReachLeaf>();
  const walked = new Map<string, LeavesFound>();
  // A caller writes the words, and a map takes as long as its keys are, so a
  // key is made of numbers: one for each word, set and state of the joins.
  const numbers = new Map<string, number>();
  const numberOf = (text: string) => {
    let number = numbers.get(text);
    if (number === undefined) {
      budget.spend(text.length);
      number = numbers.size;
      numbers.set(text, number);
    }
    return number;
  };
  const numbered = new WeakMap<object, number>();
  const once = (of: object, number: () => number) => {
    let known = numbered.get(of);
    if (known === undefined) numbered.set(of, (known = number()));
    return known;
  };
  const setNumber = (words: ReadonlySet<string>) =>
    once(words, () => {
      budget.spend(words.size);
      return numberOf(
        [...words]
          .map(numberOf)
          .sort((a, b) => a - b)
          .join(),
      );
    });
  const joinsNumber = (joins: readonly JoinState[]) =>
    once(joins, () => {
      budget.spend(joins.length);
      const each = joins.map((join) =>
        once(join, () => {
          const { from, to, active, direction } = join;
          return numberOf(
            `${from.model}.${from.field}|${to.model}.${to.field}|${String(active)}|${direction}`,
          );
        }),
      );
      return numberOf(each.join());
    });
  const uncataloguedNumber = (joins: ReachContext["uncatalogued"]) =>
    once(joins, () => {
      budget.spend(joins.length);
      return numberOf(
        joins
          .map(
            ({ active, direction }) => `${String(active)} ${direction ?? ""}`,
          )
          .join(),
      );
    });
  const noModels: ReadonlySet<string> = new Set();
  const keys = new WeakMap<ReachContext, string>();
  const contextKey = (context: ReachContext) => {
    let key = keys.get(context);
    if (key === undefined) {
      key = [
        setNumber(context.excluded),
        joinsNumber(context.relationships),
        uncataloguedNumber(context.uncatalogued),
        Number(context.condition),
        setNumber(context.narrowed ?? noModels),
      ].join("|");
      keys.set(context, key);
    }
    return key;
  };
  // The first list of joins in each state stands for all: `listReader` works
  // out the ways of a list once.
  const joinLists = new Map<number, ReachContext["relationships"]>();
  const uncataloguedLists = new Map<number, ReachContext["uncatalogued"]>();
  const first = <T>(lists: Map<number, T>, number: number, list: T) => {
    const known = lists.get(number) ?? list;
    lists.set(number, known);
    return known;
  };
  const visiting = new Set<string>();
  const nothing = (): LeavesFound => ({
    leaves: new Map(),
    unknown: false,
    joinsUnknown: false,
    listed: new Set(),
    compared: new Set(),
    overRows: false,
  });
  /** Found so far, which a walk under way records for its word. */
  let recording = nothing();
  let nesting = 0;
  const unreadJoins = () => {
    recording.unknown = recording.joinsUnknown = true;
  };
  const read = new Map<
    string,
    { tokens: string[]; hidden: boolean; unmodelled: boolean }
  >();
  /** For each token list, the index of the bracket that closes each one opened. */
  const closers = new WeakMap<string[], number[]>();
  const tokensOf = (text: string) => {
    let known = read.get(text);
    if (!known) {
      // Charged before the scan and by the character: one long word is work too.
      budget.spend(text.length);
      const { source, literals } = scanWarningText(text);
      // A join's name and direction are written in quotes, which the scan
      // blanks in place: a literal of one word is kept as a token of its own.
      const kept: string[] = [];
      let from = 0;
      for (const [start, end] of literals) {
        const literal = text.slice(start, end);
        if (!/^'\w+'$/.test(literal) || literal.length > MAX_WORD) continue;
        kept.push(source.slice(from, start), literal);
        from = end;
      }
      kept.push(source.slice(from));
      const tokens =
        kept
          .join("")
          .match(
            /'\w+'|[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)?|[(),|:[\]]|[^\s\w(),|:'[\]]+|\d\w*/g,
          ) ?? [];
      // No dataset has a name this long. Whatever it is, it is not read.
      const long = listing && tokens.some((token) => token.length > MAX_WORD);
      if (long) tokens.length = 0;
      const closes: number[] = [];
      const open: number[] = [];
      tokens.forEach((token, at) => {
        if (token === "(") open.push(at);
        else if (token === ")") {
          const opened = open.pop();
          if (opened !== undefined) closes[opened] = at;
        }
      });
      closers.set(tokens, closes);
      const hidden =
        long ||
        endsElsewhere(text, literals) ||
        hidesInDate(text) ||
        // Statements and explore blocks are not read.
        /[;{}]|::|(?<![=!<>])=(?!=)/.test(source) ||
        // A space beside the dot of a field would hide its model.
        /\b[a-zA-Z_]\w*(?:\s+\.\s*|\.\s+)[a-zA-Z_]/.test(source);
      // Nor is what a function written with ! does to a filter.
      const unmodelled = /\w!\s*\(/.test(source);
      known = { tokens, hidden, unmodelled };
      read.set(text, known);
    }
    if (known.hidden) unreadJoins();
    recording.unknown ||= known.unmodelled;
    return known.tokens;
  };
  /** The index of the bracket closing the one at `open`, or the end. */
  const closing = (tokens: string[], open: number) =>
    closers.get(tokens)?.[open] ?? tokens.length;
  /** [start, end) split at each top-level `separator`. */
  const split = (
    tokens: string[],
    start: number,
    end: number,
    separator: string,
  ) => {
    const parts: [number, number][] = [];
    let depth = 0,
      from = start;
    for (let at = start; at < end; at++) {
      const token = tokens[at];
      if (token === "(" || token === "[") depth++;
      else if (token === ")" || token === "]") depth--;
      else if (depth === 0 && token === separator) {
        parts.push([from, at]);
        from = at + 1;
      }
    }
    parts.push([from, end]);
    return parts;
  };
  /** The context a context function gives what it wraps, if it is one. */
  const modified = (
    name: string,
    tokens: string[],
    argumentRanges: [number, number][],
    context: ReachContext,
  ): ReachContext | undefined => {
    if (EXCLUDES.has(name)) {
      budget.spend(context.excluded.size + argumentRanges.length);
      const excluded = new Set(context.excluded);
      let keepFilters = false;
      for (const [start, end] of argumentRanges) {
        if (tokens[start + 1] === ":") {
          keepFilters ||=
            tokens[start] === "keep_filters" && tokens[start + 2] === "true";
          continue;
        }
        // A bare model name drops filters beyond that model's own fields on
        // anfra 0.24.0, by a rule this reading does not model.
        const word = tokens[start] ?? "";
        if (end - start !== 1 || !word.includes(".")) recording.unknown = true;
        excluded.add(word);
      }
      return keepFilters ? context : { ...context, excluded };
    }
    if (name !== "with_relationships") return undefined;
    if (argumentRanges.length === 0) unreadJoins();
    let next = context;
    const seen = new Set<number>();
    for (const [start, end] of argumentRanges) {
      budget.spend(context.relationships.length + context.uncatalogued.length);
      const after = switched(tokens, start, end, next, seen);
      if (after) next = after;
      else unreadJoins();
    }
    if (next === context) return next;
    const { relationships, uncatalogued } = next;
    return {
      ...next,
      relationships: first(
        joinLists,
        joinsNumber(relationships),
        relationships,
      ),
      uncatalogued: first(
        uncataloguedLists,
        uncataloguedNumber(uncatalogued),
        uncatalogued,
      ),
    };
  };
  /**
   * The context after one entry of with_relationships, or undefined for a form
   * this reading does not know: `a.x > b.y` or a join's name in quotes, which
   * switch it on, and `relationship(...)` around either with a flag and, if
   * written, a direction.
   */
  const switched = (
    tokens: string[],
    start: number,
    end: number,
    context: ReachContext,
    seen: Set<number>,
  ): ReachContext | undefined => {
    let what: [number, number] = [start, end],
      active = true,
      direction: RelationshipAnswer["direction"] | undefined;
    if (tokens[start] === "relationship" && tokens[start + 1] === "(") {
      if (closing(tokens, start + 1) !== end - 1) return undefined;
      const [join, ...rest] = split(tokens, start + 2, end - 1, ",");
      const [flag, way, ...more] = rest.map(([from, to]) =>
        to - from === 1 ? tokens[from] : undefined,
      );
      if (!join || more.length || (flag !== "true" && flag !== "false"))
        return undefined;
      if (rest.length === 2 && way !== "'one_way'" && way !== "'two_way'")
        return undefined;
      what = join;
      active = flag === "true";
      if (way) direction = way === "'one_way'" ? "one_way" : "two_way";
    }
    const [left = "", operator = "", right = ""] = tokens.slice(...what);
    const length = what[1] - what[0];
    const named = length === 1 && /^'\w+'$/.test(left) && left.slice(1, -1);
    const found = context.relationships.filter(
      ({ name, from, to, cardinality }) =>
        named
          ? name === named
          : length === 3 &&
            operator === (cardinality === "many_to_one" ? ">" : "-") &&
            left === `${from.model}.${from.field}` &&
            right === `${to.model}.${to.field}`,
    );
    const leftOut = named
      ? context.uncatalogued.filter(({ name }) => name === named)
      : [];
    if (found.length + leftOut.length !== 1) return undefined;
    // One call naming a join twice: which entry anfra takes is not modelled.
    const at = found[0]
      ? context.relationships.indexOf(found[0])
      : -1 - context.uncatalogued.findIndex((each) => each === leftOut[0]);
    if (seen.has(at)) return undefined;
    seen.add(at);
    // On again without a direction, after a switch turned it off and gave one:
    // which of the two directions anfra takes is not modelled.
    if (
      found[0] &&
      !direction &&
      !found[0].active &&
      found[0].direction !== relationships[at]?.direction
    )
      return undefined;
    return {
      ...context,
      relationships: context.relationships.map((each) =>
        each === found[0]
          ? { ...each, active, direction: direction ?? each.direction }
          : each,
      ),
      uncatalogued: context.uncatalogued.map((each) =>
        each === leftOut[0]
          ? { ...each, active, ...(direction && { direction }) }
          : each,
      ),
    };
  };
  const reference = (word: string, context: ReachContext) => {
    const text = definitions.get(word);
    if (text === undefined) {
      const [model = "", column] = word.split(".");
      if (models.has(model)) {
        const read =
          column === undefined && !context.condition
            ? { ...context, condition: true }
            : context;
        const key = `${model}\0${contextKey(read)}`;
        const leaf = leaves.get(key) ?? { model, ...read };
        leaves.set(key, leaf);
        recording.leaves.set(key, leaf);
      } else if (column !== undefined) unreadJoins();
      return;
    }
    if (visiting.has(word)) {
      unreadJoins();
      return;
    }
    const key = `${String(numberOf(word))}|${contextKey(context)}`;
    let found = walked.get(key);
    if (!found) {
      visiting.add(word);
      const outer = recording;
      found = recording = nothing();
      const tokens = tokensOf(text);
      segment(tokens, 0, tokens.length, context);
      recording = outer;
      walked.set(key, found);
      visiting.delete(word);
    }
    budget.spend(1 + found.leaves.size);
    for (const [at, leaf] of found.leaves) recording.leaves.set(at, leaf);
    recording.unknown ||= found.unknown;
    recording.joinsUnknown ||= found.joinsUnknown;
    for (const model of found.listed) recording.listed.add(model);
    for (const model of found.compared) recording.compared.add(model);
    recording.overRows ||= found.overRows;
  };
  /** `context` with the models whose fields these conditions name, for `listing`. */
  const narrowed = (
    tokens: string[],
    ranges: readonly [number, number][],
    context: ReachContext,
  ): ReachContext => {
    if (!listing) return context;
    const more = new Set<string>();
    for (const [start, end] of ranges) {
      budget.spend(end - start);
      for (let at = start; at < end; at++) {
        const token = tokens[at] ?? "";
        if (token.includes("."))
          for (const model of modelsBehind(token)) more.add(model);
      }
    }
    if ([...more].every((model) => context.narrowed?.has(model)))
      return context;
    budget.spend(context.narrowed?.size ?? 0);
    return {
      ...context,
      narrowed: new Set([...(context.narrowed ?? []), ...more]),
    };
  };
  const isCall = (tokens: string[], at: number) =>
    tokens[at + 1] === "(" && /^[a-zA-Z_]\w*$/.test(tokens[at] ?? "");
  /** Whether a metric, a measure or a call stands anywhere in this stretch. */
  const holdsMetric = (tokens: string[], start: number, end: number) => {
    budget.spend(end - start);
    for (let at = start; at < end; at++)
      if (
        definitions.get(tokens[at] ?? "") !== undefined ||
        (isCall(tokens, at) && tokens[at] !== "relationship")
      )
        return true;
    return false;
  };
  /**
   * Whether a pipe after this stretch applies to all of it. A pipe binds more
   * loosely than arithmetic and more tightly than a comparison, `and` or `or`:
   * in `a > b | f()` it applies to b alone. So the stretch must be terms joined
   * by + - * /, after a name of its own at most: anything else is not read.
   */
  const isArithmetic = (tokens: string[], start: number, end: number) => {
    budget.spend(end - start);
    let at = tokens[start + 1] === ":" ? start + 2 : start;
    while (at < end) {
      if (tokens[at] === "-") at++;
      const token = tokens[at] ?? "";
      if (token === "(") at = closing(tokens, at) + 1;
      else if (isCall(tokens, at) && !INFIX_WORDS.has(token))
        at = closing(tokens, at + 1) + 1;
      else if (/^\d/.test(token)) at += tokens[at + 1] === "." ? 3 : 1;
      else if (
        /^\w+\.\w+$/.test(token) ||
        definitions.get(token) !== undefined ||
        models.has(token)
      )
        at++;
      else return false;
      if (at === end) return true;
      if (!/^[+\-*/]$/.test(tokens[at] ?? "")) return false;
      at++;
    }
    return false;
  };
  /** The call at `at` walked under `context`; returns the index after it. */
  const call = (tokens: string[], at: number, context: ReachContext) => {
    const name = tokens[at] ?? "";
    const close = closing(tokens, at + 1);
    const argumentRanges = split(tokens, at + 2, close, ",");
    if (UNMODELLED_CONTEXT.has(name)) recording.unknown = true;
    listedBy(name, tokens, argumentRanges);
    const [first, ...rest] = argumentRanges;
    // The function form is read only around a metric. Without one the call is an
    // argument of a function that applies it, which this reading does not model.
    if (
      CONTEXT_CHANGES.has(name) &&
      !(
        first &&
        holdsMetric(tokens, first[0], first[1]) &&
        isArithmetic(tokens, ...(split(tokens, ...first, "|")[0] ?? first))
      )
    )
      unreadJoins();
    // `where` alone, with nothing to select from, is such an argument too.
    if (name === "where" && rest.length === 0) unreadJoins();
    const inner = first && modified(name, tokens, rest, context);
    if (first && (inner || name === "where")) {
      segment(
        tokens,
        first[0],
        first[1],
        inner || narrowed(tokens, rest, context),
      );
      if (name === "where") conditions(tokens, rest, context);
    } else
      for (const [start, end] of argumentRanges)
        segment(tokens, start, end, context);
    return close + 1;
  };
  /**
   * A field of each model a stretch names, and whether it reads other rows. What
   * an aggregate sums up is not among them; what any other call names is.
   */
  const fieldsIn = (tokens: string[], ranges: [number, number][]) => {
    const fields = new Map<string, string>();
    let rows = false;
    for (const [start, end] of ranges) {
      budget.spend(end - start);
      for (let at = start; at < end; at++) {
        const token = tokens[at] ?? "";
        const [model = "", column] = token.split(".");
        if (definitions.get(token) !== undefined) rows = true;
        else if (column !== undefined && models.has(model))
          fields.set(model, token);
        else if (isCall(tokens, at) && !INFIX_WORDS.has(token)) {
          rows ||= !ROW_FUNCTIONS.has(token);
          if (AGGREGATES.has(token)) at = closing(tokens, at + 1);
        }
      }
    }
    return { fields, rows };
  };
  const list = (fields: ReadonlyMap<string, string>) => {
    for (const model of fields.keys()) recording.listed.add(model);
  };
  /**
   * What a function lists rows by: every model it names, unless its effect is
   * read elsewhere. So one this reading does not know, such as a window
   * function, counts as a list. The check for shared lists has its own.
   */
  const listedBy = (
    name: string,
    tokens: string[],
    ranges: [number, number][],
  ) => {
    if (listing || ROW_FUNCTIONS.has(name) || READ_ELSEWHERE.has(name)) return;
    const { fields } = fieldsIn(tokens, ranges);
    if (fields.size > 1 || !AGGREGATES.has(name)) list(fields);
    recording.overRows ||= !AGGREGATES.has(name) && !LISTS.has(name);
  };
  /**
   * The conditions one stretch selects by. Fields of one model they compare
   * only select rows. For one condition over fields of several, or with a value
   * read from rows beside them, anfra lists the rows that match first.
   */
  const conditions = (
    tokens: string[],
    ranges: [number, number][],
    context: ReachContext,
  ) => {
    if (!listing) {
      const all = fieldsIn(tokens, ranges);
      for (const model of all.fields.keys()) recording.compared.add(model);
      if (all.rows) {
        list(all.fields);
        for (const field of all.fields.values())
          reference(field, { ...context, condition: true });
      } else
        for (const range of ranges) {
          const { fields } = fieldsIn(tokens, [range]);
          if (fields.size > 1) list(fields);
        }
    }
    for (const range of ranges) conditionValues(tokens, range, context);
  };
  /**
   * What a condition reads from rows of its own: a call that is no function of
   * one row, as max(dates.day), and a metric.
   */
  const conditionValues = (
    tokens: string[],
    [start, end]: [number, number],
    context: ReachContext,
  ) => {
    if (nesting >= MAX_NESTING) {
      unreadJoins();
      return;
    }
    nesting++;
    budget.spend(2 * (end - start));
    compared(tokens, [start, end], { ...context, condition: true }, context);
    nesting--;
  };
  const compared = (
    tokens: string[],
    [start, end]: [number, number],
    inside: ReachContext,
    context: ReachContext,
  ) => {
    if (split(tokens, start, end, "|").length > 1) {
      segment(tokens, start, end, inside);
      return;
    }
    for (let at = start; at < end; at++) {
      const token = tokens[at] ?? "";
      const called = tokens[at + 1] === "(" && /^[a-zA-Z_]\w*$/.test(token);
      if (called && !ROW_FUNCTIONS.has(token))
        at = call(tokens, at, inside) - 1;
      else if (called || token === "(") {
        const open = called ? at + 1 : at;
        at = closing(tokens, open);
        for (const range of split(tokens, open + 1, at, ","))
          conditionValues(tokens, range, context);
      } else if (definitions.get(token) !== undefined) reference(token, inside);
    }
  };
  /**
   * An argument or a bracket. Each pipe applies to all before it, the
   * arguments of the pipes before it too, so the last one is read first.
   */
  const segment = (
    tokens: string[],
    start: number,
    end: number,
    context: ReachContext,
  ) => {
    if (nesting >= MAX_NESTING) {
      unreadJoins();
      return;
    }
    nesting++;
    budget.spend(2 * (end - start));
    pipeline(tokens, start, end, context);
    nesting--;
  };
  const pipeline = (
    tokens: string[],
    start: number,
    end: number,
    context: ReachContext,
  ) => {
    const [operand, ...pipes] = split(tokens, start, end, "|");
    let inner = context;
    /** `isArithmetic` of the operand: one scan, however many pipes ask. */
    let arithmetic: boolean | undefined;
    for (const [from, to] of pipes.reverse()) {
      const name = tokens[from] ?? "";
      const close = closing(tokens, from + 1);
      if (tokens[from + 1] !== "(" || close + 1 !== to) {
        unreadJoins();
        continue;
      }
      if (UNMODELLED_CONTEXT.has(name)) recording.unknown = true;
      if (
        CONTEXT_CHANGES.has(name) &&
        operand &&
        !(arithmetic ??= isArithmetic(tokens, operand[0], operand[1]))
      )
        unreadJoins();
      const argumentRanges = split(tokens, from + 2, close, ",");
      const next = modified(name, tokens, argumentRanges, inner);
      if (next) inner = next;
      else if (name === "where") {
        conditions(tokens, argumentRanges, inner);
        inner = narrowed(tokens, argumentRanges, inner);
      } else {
        listedBy(name, tokens, argumentRanges);
        for (const range of argumentRanges)
          segment(tokens, range[0], range[1], inner);
      }
    }
    if (!operand) return;
    for (let at = operand[0]; at < operand[1];) {
      const token = tokens[at] ?? "";
      if (tokens[at + 1] === "(" && /^[a-zA-Z_]\w*$/.test(token))
        at = call(tokens, at, inner);
      else if (token === "(") {
        const close = closing(tokens, at);
        segment(tokens, at + 1, close, inner);
        at = close + 1;
      } else {
        if (tokens[at + 1] !== ":" && /^[a-zA-Z_]/.test(token))
          reference(token, inner);
        at++;
      }
    }
  };
  const dataset: ReachContext = {
    excluded: new Set(),
    relationships,
    uncatalogued,
    condition: false,
  };
  const reading = (walk: () => void) => {
    const outer = recording;
    const found = (recording = nothing());
    walk();
    recording = outer;
    return found;
  };
  return {
    metric: (name: string) =>
      reading(() => {
        reference(name, dataset);
      }),
    /** A measure as a query writes it, such as `metric | where(...)`. */
    measure: (text: string) =>
      reading(() => {
        const tokens = tokensOf(text);
        segment(tokens, 0, tokens.length, dataset);
      }),
    modelsBehind,
    /** Whether a measure's bare name is one the dataset defines. */
    defines: (name: string) => definitions.has(name),
  };
}

/** The longest word the check for shared lists reads; anfra's names are far shorter. */
const MAX_WORD = 200;

/** The work one query's check for shared lists may take (WorkBudget). */
const LISTS_WORK = 500_000;
/**
 * The work one check of the filters of a query or a page may take: over twice
 * what 64 metrics under 300 filters take in a large dataset.
 */
const FILTERS_WORK = 2_000_000;

/**
 * The models a `model.field` word reads: its own, and those of the fields its
 * definition names, as a dimension taken from a joined model does. None for a
 * word that is no field of this dataset's models.
 */
function fieldModels(
  definition: Pick<ShowDataset, "models">,
  budget?: WorkBudget,
) {
  const models = new Map(
    definition.models?.map((each) => [
      each.name,
      new Map(each.fields.map((field) => [field.name, field.definition])),
    ]),
  );
  /** The fields each field's own definition names, read once. */
  const named = new Map<string, ReadonlySet<string>>();
  const known = new Map<string, ReadonlySet<string>>();
  const none: ReadonlySet<string> = new Set();
  const namedBy = (field: string) => {
    const [model = "", column = ""] = field.split(".");
    const text = models.get(model)?.get(column);
    if (!text) return none;
    let found = named.get(field);
    if (!found) {
      budget?.spend(text.length);
      // Neither a word in quotes nor one in a comment is a field.
      const source = scanWarningText(text).source.replace(/--.*/g, "");
      found = fieldsNamed([source], models);
      named.set(field, found);
    }
    return found;
  };
  return (field: string): ReadonlySet<string> => {
    const [name = ""] = field.split(".");
    if (!models.has(name)) return none;
    let found = known.get(field);
    if (!found) {
      const all = new Set([name]);
      const seen = new Set([field]);
      for (const each of seen) {
        all.add(each.slice(0, each.indexOf(".")));
        const next = namedBy(each);
        budget?.spend(1 + next.size);
        for (const one of next) seen.add(one);
      }
      found = all;
      known.set(field, found);
    }
    return found;
  };
}

type AskedJoins = Pick<DatasetJoins, "value" | "uncatalogued">;

/**
 * How one query's measures reach what they count (shared-lists.ts), under
 * filters and breakdowns on the fields `shared`. A measure whose joins cannot
 * be read is undefined, and so is every one that switches a join while the
 * dataset's joins are unread; one that switches none then needs no list.
 */
function measureLists(
  definition: Pick<ShowDataset, "metrics" | "models">,
  joins: AskedJoins,
  shared: ReadonlySet<string>,
  budget: WorkBudget,
) {
  const reader = leafReader(
    definition,
    joins.value ?? [],
    joins.uncatalogued ?? [],
    budget,
    true,
  );
  const listsOf = listReader(shared, reader.modelsBehind, budget);
  return (measure: string): ListWays => {
    if (/^[a-zA-Z_]\w*$/.test(measure) && !reader.defines(measure))
      return undefined;
    const { joinsUnknown, leaves } = reader.measure(measure);
    if (joinsUnknown) return undefined;
    return joins.value === undefined
      ? new Map()
      : listsOf([...leaves.values()]);
  };
}

/** A query's text as `queryLists` reads it. */
function readMeasures(aql: string, budget: WorkBudget) {
  budget.spend(aql.length);
  const { source, literals, measureRanges, explores } = scanWarningText(aql);
  // Metrics the query defines for itself, as in `metric a = b | where(...);`.
  const own = [...source.matchAll(/\bmetric\s+([a-zA-Z_]\w*)\s*=([^;]*)/g)].map(
    (match) => {
      const end = match.index + match[0].length;
      return {
        name: match[1] ?? "",
        range: [end - (match[2] ?? "").length, end] as [number, number],
        whole: [match.index, end] as [number, number],
      };
    },
  );
  const cut = [...own.map(({ whole }) => whole), ...measureRanges].sort(
    ([a], [b]) => a - b,
  );
  let around = "",
    rest = "",
    at = 0;
  for (const [start, end] of cut) {
    around += `${source.slice(at, start)} `;
    rest += `${aql.slice(at, start)} `;
    at = Math.max(at, end);
  }
  const measures = new Map<string, string[]>();
  for (const [start, end] of measureRanges) {
    const written = aql.slice(start, end).trim();
    if (!written) continue;
    const measure = written.replace(/^\w+\s*:(?!:)\s*/, "");
    const same = measures.get(measure);
    if (same) same.push(written);
    else measures.set(measure, [written]);
  }
  return {
    /** Each distinct measure without its name, and as the query writes it. */
    measures,
    metrics: own.map(({ name, range }) => ({
      name,
      definition: aql.slice(...range),
      fqn: name,
      role: "metric" as const,
      type: "number",
      hidden: true,
    })),
    /** Everything else, without what stands in quotes. */
    around: around + source.slice(at),
    /** The same as written, without its metrics and the semicolons that end them. */
    rest: (rest + aql.slice(at)).split(";").join(" "),
    explores,
    /** Whether part of the query may be hidden from this reading. */
    hidden: endsElsewhere(aql, literals),
  };
}

/** The measures of these groups as the query writes them, else by the names it gives them. */
function writtenGroups(aql: string, { names, groups }: LostTotals) {
  const { measureRanges, explores } = scanWarningText(aql);
  const written = measureRanges
    .map((range) => aql.slice(...range).trim())
    .filter(Boolean);
  const texts =
    explores === 1 && written.length === names.length ? written : names;
  return groups.map((group) => group.map((at) => texts[at] ?? ""));
}

/**
 * The query with one group of its measures at a time, or none where they do
 * not stand in one block. None sorts by a measure, which only one of them has:
 * their rows are sorted once they are joined (joinApart).
 */
function apartQueries(
  aql: string,
  groups: readonly (readonly string[])[],
  repeats: readonly (readonly number[])[],
): ApartQuery[] {
  const { measureRanges, explores, source } = scanWarningText(aql);
  const ranges = measureRanges.filter((range) => aql.slice(...range).trim());
  const written = ranges.map((range) => aql.slice(...range).trim());
  const [first, last] = [ranges[0], ranges.at(-1)];
  const oneBlock = ranges.every(
    ([, end], at) =>
      at === ranges.length - 1 ||
      aql.slice(end, ranges[at + 1]?.[0]).trim() === ",",
  );
  if (!first || !last || explores !== 1 || !oneBlock) return [];
  const names = new Set(written.map((measure) => /^\w+/.exec(measure)?.[0]));
  let after = aql.slice(last[1]);
  // `source` is the query without what stands in quotes, place for place.
  const sorts = /\bsorts \{ ([^{}]*) \}/.exec(source.slice(last[1]));
  if (sorts !== null) {
    const kept = (sorts[1] ?? "")
      .split(", ")
      .filter((each) => !names.has(/^\w+/.exec(each)?.[0]));
    after =
      after.slice(0, sorts.index) +
      (kept.length > 0 ? `sorts { ${kept.join(", ")} }` : "") +
      after.slice(sorts.index + sorts[0].length);
  }
  const queries = groups.map((group, at) => ({
    aql: `${aql.slice(0, first[0])} ${group.join(", ")} ${after}`,
    places: group.map((measure) => written.indexOf(measure)),
    repeats: repeats[at - groups.length + repeats.length],
  }));
  // Each measure of the query once, and no other.
  const places = new Set(queries.flatMap((query) => query.places));
  return places.size === written.length && !places.has(-1) ? queries : [];
}

/**
 * Whether measures of this query may leave another without its total: there are
 * two or more, by a breakdown (lost-totals.ts). Yes where its text does not tell.
 */
function mayLoseTotals(aql: string) {
  const { source, measures, explores, unfinished } = scanWarningText(aql);
  if (unfinished || explores > 1) return true;
  return explores === 1
    ? measures.length > 1 && /\bdimensions\b/.test(source)
    : source.includes(",");
}

/** Whether a query over this dataset can switch a join at all. */
export const switchesJoins = (definition: ShowDataset, aql = "") =>
  [
    aql,
    ...(definition.metrics ?? []).map((field) => field.definition),
    ...(definition.models ?? []).flatMap(({ fields }) =>
      fields.map((field) => field.definition),
    ),
  ].some((text) => text?.includes("with_relationships"));

/**
 * What anfra would answer wrong because two measures of this query count the
 * same thing by different joins (shared-lists.ts). `fields` are those the
 * query is narrowed by beside its text: its structured filters and row rules.
 */
export function queryLists(
  definition: ShowDataset,
  joins: AskedJoins,
  aql: string,
  fields: readonly string[],
  budget = new WorkBudget(LISTS_WORK),
): SharedLists {
  if (!switchesJoins(definition, aql)) return undefined;
  // `unappliedFields` says that a query this long is not checked.
  if (aql.length > WARNING_PLAN_MAX_CHARS) return undefined;
  try {
    const read = readMeasures(aql, budget);
    const { measures, metrics, around, explores } = read;
    const shared = fieldsNamed(
      [
        around,
        ...fields.map((field) => {
          budget.spend(field.length);
          return scanWarningText(field).source;
        }),
      ],
      new Set(definition.models?.map(({ name }) => name)),
    );
    const listsOf = measureLists(
      {
        ...definition,
        metrics: [...(definition.metrics ?? []), ...metrics],
      },
      joins,
      shared,
      budget,
    );
    // Without an explore no measure can be told from the rest.
    if (explores === 0) {
      const ways = listsOf(read.rest);
      return ways === undefined || read.hidden || mixedLists(ways)
        ? { kind: "unread", measures: [] }
        : undefined;
    }
    const asked = [...measures.keys()];
    const found = sharedLists(asked, listsOf, budget);
    // Which of several explores each measure is in is not read here, nor what
    // a query's own block of relationships makes of each measure's joins.
    const ownJoins = /\brelationships\s*\{/.test(around);
    if (explores > 1 || ownJoins)
      return found || read.hidden || (ownJoins && asked.length > 1)
        ? { kind: "unread", measures: asked }
        : undefined;
    return found?.kind === "apart"
      ? {
          kind: "apart",
          groups: found.groups.map((group) =>
            group.flatMap((measure) => measures.get(measure) ?? []),
          ),
        }
      : (found ?? (read.hidden ? { kind: "unread", measures: [] } : undefined));
  } catch (error) {
    if (error instanceof WorkSpent) return { kind: "unread", measures: [] };
    throw error;
  }
}

/**
 * Which filters reach which metrics of one query or page, from the definitions
 * anfra showed and the relationships the catalog holds. All its answers draw on
 * one budget; once that is spent, every answer left is that nobody can tell.
 * `asked` holds the fields all of it is narrowed by, and those it is broken down
 * by, or that nobody can name those. anfra finds the rows a metric lists together
 * with a breakdown, through whatever connects them, so beside one outside the
 * list no filter is ruled out. Another filter counts as a condition around the
 * metric. Beside any breakdown no filter is ruled out for a metric worked out
 * over the rows of the answer, such as a rank.
 */
export function filterCheck(
  definition: ShowDataset,
  relationships: JoinState[],
  dimensions: ReadonlyMap<string, boolean | null>,
  uncatalogued: UncataloguedJoinState[] = [],
  asked: {
    filters?: readonly string[];
    breakdowns?: readonly string[] | "unknown";
  } = {},
  budget = new WorkBudget(FILTERS_WORK),
) {
  const { breakdowns = [] } = asked;
  const modelOf = (field: string) => field.slice(0, field.indexOf("."));
  const narrowing = new Set((asked.filters ?? []).map(modelOf));
  const withOthers = (listed: ReadonlySet<string>) => {
    const outside = (field: string) => !listed.has(modelOf(field));
    return (
      listed.size > 0 && (breakdowns === "unknown" || breakdowns.some(outside))
    );
  };
  let spent = false;
  /** What `work` finds, or `otherwise` where the budget does not cover it. */
  const within = <T>(work: () => T, otherwise: T): T => {
    if (spent) return otherwise;
    try {
      return work();
    } catch (error) {
      if (!(error instanceof WorkSpent)) throw error;
      spent = true;
      return otherwise;
    }
  };
  const reader = leafReader(definition, relationships, uncatalogued, budget);
  type Read = {
    leaves: ReachLeaf[] | undefined;
    excluded: Set<string>;
    /** It lists rows across several models, so no filter is ruled out. */
    acrossModels: boolean;
    /** Its number is worked out over the rows a breakdown gives (`LeavesFound`). */
    overRows: boolean;
    /** By the filter's model, or by its field where a leaf excludes that. */
    answers: Map<string, boolean | undefined>;
  };
  const read = new Map<string, Read>();
  const readMetric = (metric: string) => {
    let known = read.get(metric);
    if (!known) {
      const { unknown, leaves, listed, compared, overRows } =
        reader.metric(metric);
      const excluded = new Set<string>();
      for (const leaf of leaves.values()) {
        budget.spend(1 + leaf.excluded.size);
        for (const field of leaf.excluded) excluded.add(field);
      }
      known = {
        leaves: unknown ? undefined : [...leaves.values()],
        excluded,
        overRows,
        acrossModels:
          listed.size > 1 ||
          withOthers(listed) ||
          narrowsList(listed, new Set([...compared, ...narrowing]), [
            { relationships, uncatalogued },
            ...leaves.values(),
          ]),
        answers: new Map(),
      };
      read.set(metric, known);
    }
    return known;
  };
  const shown = new Map(
    definition.models?.map((each) => [
      each.name,
      new Map(each.fields.map(({ name, role }) => [name, role])),
    ]),
  );
  const isDimension = (field: string) => {
    const at = field.indexOf(".");
    const fields = shown.get(field.slice(0, at));
    if (!fields) return false;
    const role = fields.get(field.slice(at + 1));
    return role ? role === "dimension" : dimensions.has(field);
  };
  type Joins = Pick<ReachLeaf, "relationships" | "uncatalogued">;
  // The reader gives leaves whose joins are in one state the same lists.
  const ways = new Map<string, Map<Joins["relationships"], Set<string>>>();
  const reachable = (source: string, joins: Joins["relationships"]) => {
    const known = ways.get(source) ?? new Map<typeof joins, Set<string>>();
    ways.set(source, known);
    let reached = known.get(joins);
    if (!reached) {
      reached = reachableModels(joins, source);
      budget.spend(reached.size * joins.length);
      known.set(joins, reached);
    }
    return reached;
  };
  const towardsMany = new Map<Joins["relationships"], Joins["relationships"]>();
  /** The same joins, each carrying a filter from the one side to the many alone. */
  const oneWay = (joins: Joins["relationships"]) => {
    let known = towardsMany.get(joins);
    if (!known) {
      budget.spend(joins.length);
      known = joins.map((join) => ({
        ...join,
        cardinality: "many_to_one",
        direction: "one_way",
      }));
      towardsMany.set(joins, known);
    }
    return known;
  };
  const widened = new Map<
    Joins["relationships"],
    Map<Joins["uncatalogued"], Joins["relationships"]>
  >();
  /**
   * The same joins with those the catalog leaves out open both ways, which is
   * more than anfra carries: what a filter does not reach even so, it does not
   * reach.
   */
  const openBothWays = ({ relationships, uncatalogued }: Joins) => {
    const known =
      widened.get(relationships) ??
      new Map<Joins["uncatalogued"], Joins["relationships"]>();
    widened.set(relationships, known);
    let all = known.get(uncatalogued);
    if (!all) {
      budget.spend(relationships.length + uncatalogued.length);
      const open = uncatalogued.filter(({ active }) => active);
      all = open.length
        ? [
            ...relationships,
            ...open.map(({ name, models: [from, to] }) => ({
              name,
              from: { model: from, field: "" },
              to: { model: to, field: "" },
              cardinality: "many_to_one" as const,
              active: true,
              direction: "two_way" as const,
            })),
          ]
        : relationships;
      known.set(uncatalogued, all);
    }
    return all;
  };
  /**
   * Whether a condition on one of `compared` narrows a list by one of `listed`
   * from another model. anfra then reads the list from rows that connect the
   * two, so a filter on those counts as well. It does so where the condition
   * comes to the list back across a join, from many rows to one.
   */
  const narrowsList = (
    listed: ReadonlySet<string>,
    compared: ReadonlySet<string>,
    states: readonly Joins[],
  ) => {
    // Many leaves are read under the same joins: each state counts once.
    const distinct = new Map<unknown, Map<unknown, Joins>>();
    for (const joins of states) {
      budget.spend(1);
      const known =
        distinct.get(joins.relationships) ?? new Map<unknown, Joins>();
      distinct.set(joins.relationships, known.set(joins.uncatalogued, joins));
    }
    const each = [...distinct.values()].flatMap((known) => [...known.values()]);
    budget.spend(listed.size * compared.size * each.length);
    for (const list of listed)
      for (const from of compared) {
        if (from === list) continue;
        for (const joins of each)
          if (
            !reachable(from, oneWay(joins.relationships)).has(list) &&
            reachable(from, openBothWays(joins)).has(list)
          )
            return true;
      }
    return false;
  };
  /** Whether a filter on `field` of `source` reaches `leaf` under these joins. */
  const under = (
    leaf: ReachLeaf,
    source: string,
    excluded: boolean,
    { relationships, uncatalogued }: Joins,
  ) => {
    const reached = reachable(source, relationships);
    budget.spend(1 + uncatalogued.length);
    const open = uncatalogued.filter(({ active }) => active);
    if (!open.some(({ models }) => models.some((each) => reached.has(each))))
      return !excluded && reached.has(leaf.model);
    const widest = reachable(
      source,
      openBothWays({ relationships, uncatalogued }),
    );
    return widest.has(leaf.model) ? undefined : false;
  };
  const answer = (leaves: ReachLeaf[], source: string, field: string) => {
    const decided = leaves.map((leaf) => {
      const reaches = under(leaf, source, leaf.excluded.has(field), leaf);
      // Which joins and exclusions anfra picks rows under is not modelled, nor
      // whether rows picked otherwise change the number.
      return leaf.condition &&
        (reaches !== false ||
          under(leaf, source, false, { relationships, uncatalogued }) !== false)
        ? undefined
        : reaches;
    });
    if (decided.includes(true)) return true;
    return decided.length === 0 || decided.includes(undefined)
      ? undefined
      : false;
  };
  /** `alone`: asked of the one breakdown itself, not of a filter beside it. */
  const decide = (metric: string, field: string, alone: boolean) =>
    within<boolean | undefined>(() => {
      budget.spend(1);
      if (!isDimension(field)) return undefined;
      const { leaves, excluded, acrossModels, overRows, answers } =
        readMetric(metric);
      if (!leaves) return undefined;
      const source = field.slice(0, field.indexOf("."));
      const key = excluded.has(field) ? field : source;
      if (!answers.has(key)) answers.set(key, answer(leaves, source, field));
      const reaches = answers.get(key);
      const undecided =
        acrossModels || (overRows && !alone && breakdowns.length > 0);
      return undecided && reaches === false ? undefined : reaches;
    }, undefined);
  const reaches = (metric: string, field: string) =>
    decide(metric, field, false);
  return {
    /**
     * Whether a filter on `field` reaches `metric`. Undefined when the field is
     * no dimension of the dataset, the metric's definition cannot be read, or
     * the filter could reach a model only through a join the catalog leaves out
     * (`uncatalogued`): how anfra carries a filter through one is not modelled.
     * Such a join that is off for the metric carries nothing.
     */
    reaches,
    /**
     * Whether a breakdown by `field` splits `metric`, as `reaches` says of a
     * filter. A rank or a share is worked out over the breakdown's own rows, so
     * only another breakdown leaves that undecided.
     */
    splits: (metric: string, field: string): boolean | undefined =>
      breakdowns !== "unknown" && breakdowns.every((each) => each === field)
        ? decide(metric, field, true)
        : reaches(metric, field),
    /**
     * Whether anfra may hand one of `metrics` the days a filter chose for
     * another. anfra 0.30.0 works a filter's days out once per query, so where
     * a range join is among the joins, metrics read under different ones can
     * share them, and a filter changes a metric it has no path to.
     */
    mayShareDays: (metrics: readonly string[]): boolean => {
      const names = new Set(metrics);
      if (uncatalogued.length === 0 || names.size < 2) return false;
      return within(() => {
        // Over all of them: two ratios may each read one part under other joins.
        const contexts = new Set<string>();
        for (const metric of names) {
          const { leaves } = readMetric(metric);
          if (!leaves) return true;
          for (const leaf of leaves) {
            budget.spend(
              1 +
                leaf.excluded.size +
                leaf.relationships.length +
                leaf.uncatalogued.length,
            );
            contexts.add(
              JSON.stringify([
                [...leaf.excluded].sort(),
                leaf.relationships.map(
                  ({ active, direction }) => active && direction,
                ),
                leaf.uncatalogued.map(({ active, direction }) => [
                  active,
                  direction,
                ]),
              ]),
            );
          }
        }
        return contexts.size > 1;
      }, true);
    },
  };
}

/** `filterCheck` for one metric and field. */
export const filterReaches = (
  definition: ShowDataset,
  relationships: JoinState[],
  dimensions: ReadonlyMap<string, boolean | null>,
  metric: string,
  field: string,
  uncatalogued: UncataloguedJoinState[] = [],
) =>
  filterCheck(definition, relationships, dimensions, uncatalogued).reaches(
    metric,
    field,
  );

/**
 * Whether a filter that reaches `metric` does so only by picking days: its way
 * there first crosses into a calendar, so the metric is everyone's total on the
 * days that have a match. `mb check` reads the same from anfra's SQL
 * (checks/picked_days.py). False for a filter on the calendar itself, and where
 * the metric changes its own joins.
 */
export function picksDays(
  definition: ShowDataset,
  relationships: RelationshipAnswer[],
  dimensions: Map<string, boolean | null>,
  metric: string,
  field: string,
) {
  const source = field.slice(0, field.indexOf("."));
  const byDate = ({ to }: RelationshipAnswer) => {
    const type = definition.models
      ?.find(({ name }) => name === to.model)
      ?.fields.find(({ name }) => name === to.field)?.type;
    return type === "date" || type === "datetime";
  };
  if (relationships.some((each) => each.to.model === source && byDate(each)))
    return false;
  const scope = metricSources(definition, metric, dimensions);
  if (scope.overrides) return false;
  const crossed = fanOutOnPath(relationships, source, scope.models);
  return crossed !== null && byDate(crossed);
}

/**
 * How long a query waits for another's read of the definitions before it
 * asks anfra itself, which another process may answer.
 */
const SHARED_DEFINITIONS_WAIT_MS = 2_000;

/** What `work` gives, or nothing once `signal` aborts; `work` goes on. */
async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let left: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        left = () => {
          resolve(undefined);
        };
        signal.addEventListener("abort", left, { once: true });
      }),
    ]);
  } finally {
    if (left) signal.removeEventListener("abort", left);
  }
}

export function createQueryService(deps: QueryDeps): QueryService {
  const {
    catalog,
    authorizer,
    engine,
    audit,
    limiter,
    publicBaseUrl,
    results,
    pool,
    maskingKey,
  } = deps;
  const { ui } = deps;
  // One kept tag catalog per served dataset, so each first reader finds one.
  const placements = createPlacementReader(
    pool,
    placementCacheCatalogs(catalog.names().length),
  );
  // Absent, a query masks by the policies its tag catalog read in the
  // snapshot of its digest.
  const tagPolicies = deps.tagPolicies;
  const logger = deps.logger ?? createLogger("warn");
  // Compiled SQL lives with the service, as definitions do; its key also
  // holds the served AML, the runs in force and the UTC day.
  const compiledSql: CompiledSql = deps.compiledSql ?? compiledSqlCache();
  // Keys whose compile columns are not their SQL's: they run as AQL for the
  // life of the process, so a shape that never matches costs one look.
  const aqlOnly = new Set<string>();
  const keepAsAql = (key: string) => {
    if (aqlOnly.size >= AQL_ONLY_KEYS)
      aqlOnly.delete(aqlOnly.values().next().value ?? "");
    aqlOnly.add(key);
  };
  // Answers too, keyed as compiled SQL is and by the limits they were read
  // under; each also names the mask set of the reader that filled it.
  const queryAnswers =
    deps.queryAnswers ?? queryAnswerCache({ bytes: ANSWER_CACHE_BYTES });
  const flights = deps.answerFlights ?? answerFlights();
  const keptAnswers = deps.keptAnswers;
  const now = deps.now ?? Date.now;
  // One audit log per page or goals read: its queries' rows are written
  // together, a few inserts per read instead of one per row.
  const readLogs = new WeakMap<
    PrepaidRead,
    ReturnType<typeof batchedAuditLog>
  >();
  const readLog = (
    prepaid: PrepaidRead | undefined,
    principal: Principal,
  ): AuditLog => {
    // Only the read's own receipt, for its own reader, shares its log.
    if (
      prepaid === undefined ||
      prepaidReads.get(prepaid)?.principal !== principal
    )
      return audit;
    let log = readLogs.get(prepaid);
    if (log === undefined) {
      log = batchedAuditLog(audit);
      readLogs.set(prepaid, log);
    }
    return log;
  };
  // One page or goals read's runs in force and tag decisions, shared by its
  // queries: each query still confirms its own answer and records its own tags.
  const readShares = new WeakMap<
    PrepaidRead,
    {
      runs: ReturnType<typeof readRunsInForceOnce>;
      tags: ReturnType<typeof readTagDecisions>;
      sync: () => Promise<string | null>;
      rowPolicy: (dataset: string) => Promise<boolean>;
    }
  >();
  const readShare = (
    prepaid: PrepaidRead | undefined,
    principal: Principal,
  ) => {
    // Only the read's own receipt, for its own reader, shares them.
    if (
      prepaid === undefined ||
      prepaidReads.get(prepaid)?.principal !== principal
    )
      return undefined;
    let share = readShares.get(prepaid);
    if (share === undefined) {
      share = {
        runs: readRunsInForceOnce(pool),
        tags: readTagDecisions(authorizer, principal, tagPolicies),
        sync: latestSyncOnce(),
        rowPolicy: rowPolicyOnce(),
      };
      readShares.set(prepaid, share);
    }
    return share;
  };
  // Definitions change on redeploy: a successful read lives until a later
  // passed catalog sync (governedMetricNames).
  // anfra restarting drops them too: a deploy replaces anfra before its
  // catalog sync passes, and the new anfra may serve other definitions.
  type Governed = {
    names: ReadonlySet<string>;
    /** Absent when anfra could not be asked: nothing is allowed by it then. */
    definition?: ShowDataset;
  };
  const governedKept = new Map<string, Governed & { sync: string | null }>();
  // The SQL of one metric or dimension alone, which the masking proves and
  // never runs.
  const definitionSql = boundedCache<string>({
    entries: 1000,
    ttlMs: COMPILED_SQL_TTL_MS,
    bytes: 4 * 1024 * 1024,
    charge: (sql) => sql.length * 2,
  });
  // Counts the anfra processes seen: one may serve other definitions than the
  // last (forgetDefinitions), so SQL compiled across a change is not kept.
  let definitionsSeen = 0;
  /**
   * Compiles a definition of a dataset, or answers its kept SQL. A publish or
   * rollback in between serves other tags than these runs, and compiled other
   * SQL than is kept for them: confirm the runs before `keep`.
   */
  const definitionCompile = (
    dataset: string,
    runs: RunsInForce,
    compile: (aql: string) => Promise<string>,
  ) => {
    const digest = compileDigest(catalog, dataset);
    const fresh = new Map<string, string>();
    const seen = definitionsSeen;
    return {
      fresh: () => fresh.size > 0,
      compile: async (aql: string) => {
        if (digest === undefined) return await compile(aql);
        const key = JSON.stringify([digest, runs.stamp, dataset, aql]);
        const sql = definitionSql.get(key) ?? fresh.get(key);
        if (sql !== undefined) return sql;
        const compiled = await compile(aql);
        fresh.set(key, compiled);
        return compiled;
      },
      keep: () => {
        if (seen !== definitionsSeen) return;
        for (const [key, sql] of fresh) definitionSql.set(key, sql);
      },
    };
  };
  /**
   * Decides a metric's own value as a query of it is, without running one. A
   * query that shows the metric's targets passes what it holds already: its
   * runs in force, its read's tag decisions, its deadline and its gate.
   */
  const readMetricValue = async (
    principal: Principal,
    dataset: string,
    metric: string,
    within: {
      runs?: RunsInForce;
      decisions?: ReturnType<typeof readTagDecisions>;
      request?: PrepaidRead;
      deadline?: AbortSignal;
      gate?: AnfraGate;
    } = {},
  ): Promise<MetricReading> => {
    const runsInForce = within.runs ?? (await readRunsInForce(pool));
    const deadline = within.deadline ?? AbortSignal.timeout(engine.timeoutMs);
    const definitions = definitionCompile(dataset, runsInForce, async (aql) => {
      const run = () => engine.compile({ dataset, aql, signal: deadline });
      return (await (within.gate ? within.gate(run, deadline) : run())).sql;
    });
    const reading = await metricReading(
      {
        placements,
        db: pool,
        authorizer,
        ...(tagPolicies !== undefined && { policies: tagPolicies }),
        ...(within.decisions && { decisions: within.decisions }),
        ...(within.request && { request: within.request }),
        principal,
        runsInForce,
        key: maskingKey,
        unavailable,
        compile: definitions.compile,
      },
      dataset,
      metric,
    );
    // A publish or rollback in between serves other tags than these.
    await confirmRunsInForce(pool, runsInForce);
    definitions.keep();
    return reading;
  };
  // The read in flight of a dataset, which every query under its sync shares.
  const governedReads = new Map<
    string,
    { sync: string | null; done: Promise<Governed> }
  >();
  let definitionsWarmed: readonly string[] = [];
  const definitionsStopped = new AbortController();
  const datasetJoins = createDatasetJoins({ pool, logger });
  const { latestSync } = datasetJoins;
  /**
   * Whether the published catalog's row policy of a dataset matches the
   * one this api was built with (publishedRowPolicies).
   */
  const rowPolicyMatches = async (dataset: string) =>
    (await publishedRowPolicies(pool, catalog, [dataset])).get(dataset)
      ?.matches === true;
  /**
   * One read's row policy check of each dataset, read when its first query
   * is decided and shared by the rest, as the latest sync is. A catalog sync
   * during the read that newly marks a dataset row scoped, or changes its
   * digest, refuses the read's later queries only at the next read; a
   * publish is still refused by the confirm of each query whose masking read
   * came before it. A failed read is not shared: the next query reads again.
   */
  const rowPolicyOnce = () => {
    const reads = new Map<string, Promise<boolean>>();
    return (dataset: string) => {
      let reading = reads.get(dataset);
      if (reading === undefined) {
        const mine = rowPolicyMatches(dataset);
        reading = mine;
        reads.set(dataset, mine);
        mine.catch(() => {
          if (reads.get(dataset) === mine) reads.delete(dataset);
        });
      }
      return reading;
    };
  };
  /**
   * One read's latest passed sync, read when its first query asks and
   * shared by the rest, as the read's runs in force are: the caches it
   * validates hold the definitions of the sync the read began under, and a
   * redeploy during the read reaches the next read. A publish during the
   * read is refused by each query's runs-in-force confirm, not here. A
   * failed read is not shared: the next query reads again.
   */
  const latestSyncOnce = () => {
    let reading: Promise<string | null> | undefined;
    return () => {
      if (reading === undefined) {
        const mine = latestSync();
        reading = mine;
        mine.catch(() => {
          if (reading === mine) reading = undefined;
        });
      }
      return reading;
    };
  };

  /**
   * What anfra shows of a dataset now, under the sync the caller read. One
   * call answers everyone who asks under that sync while it runs. It is kept
   * only if no later read began and anfra did not restart meanwhile, so an
   * old answer that lands late never replaces a newer one.
   */
  function readDefinitions(
    dataset: string,
    sync: string | null,
  ): Promise<Governed> {
    const running = governedReads.get(dataset);
    if (running !== undefined && running.sync === sync) return running.done;
    // On no caller's signal: the one who leaves must not end it for the rest.
    const mine = {
      sync,
      done: showDefinitions(dataset, definitionsStopped.signal),
    };
    governedReads.set(dataset, mine);
    void mine.done.then((read) => {
      if (governedReads.get(dataset) !== mine) return;
      governedReads.delete(dataset);
      // A failed read keeps nothing, so nothing stale allows a native.
      if (read.definition === undefined) governedKept.delete(dataset);
      else governedKept.set(dataset, { ...read, sync });
    });
    return mine.done;
  }

  /** Never throws: what cannot be read allows nothing. */
  async function showDefinitions(
    dataset: string,
    signal: AbortSignal,
  ): Promise<Governed> {
    try {
      const { object } = await engine.show({ dataset, signal });
      if (object.kind !== "dataset")
        throw new Error("anfra did not return dataset definitions");
      return {
        names: new Set((object.metrics ?? []).map((metric) => metric.name)),
        definition: object,
      };
    } catch {
      // Statistics do not decide the answer, and the next query can retry.
      logger.warn("Could not read governed metric names for query statistics", {
        dataset,
      });
      return { names: new Set<string>() };
    }
  }

  async function governedMetricNames(
    dataset: string,
    signal: AbortSignal,
    latest: () => Promise<string | null> = latestSync,
  ): Promise<Governed> {
    // A read holds for the passed catalog sync it was taken under, as
    // relationships do: a publish or redeploy writes a new sync, and the next
    // query reads the definitions, and the natives they allow, again. When
    // the sync cannot be read, nothing kept is trusted and nothing is kept or
    // shared. A read that failed allows nothing: the plan wall then refuses
    // what only the dataset's definitions allowed.
    let sync: string | null;
    try {
      sync = await latest();
    } catch {
      governedKept.delete(dataset);
      return showDefinitions(dataset, signal);
    }
    const kept = governedKept.get(dataset);
    if (kept !== undefined && kept.sync === sync) return kept;
    const none: Governed = { names: new Set<string>() };
    // It waits for another's read only so long. One that failed, maybe for a
    // reason of its moment, is asked once more; one that hangs it leaves, and
    // asks on its own.
    for (let asked = 0; asked < 2; asked += 1) {
      if (governedReads.get(dataset)?.sync !== sync)
        return (
          (await untilAborted(readDefinitions(dataset, sync), signal)) ?? none
        );
      const read = await untilAborted(
        readDefinitions(dataset, sync),
        AbortSignal.any([
          signal,
          AbortSignal.timeout(SHARED_DEFINITIONS_WAIT_MS),
        ]),
      );
      if (read?.definition !== undefined) return read;
      if (signal.aborted) return none;
      if (read === undefined) return showDefinitions(dataset, signal);
    }
    return none;
  }

  async function unappliedFields(
    dataset: string,
    definition: ShowDataset | undefined,
    plan: ReturnType<typeof warningPlan>,
    columns: QueryColumn[],
    repeats: (name: string) => boolean,
    sync: () => Promise<string | null> = latestSync,
  ): Promise<QueryWarning[]> {
    const started = performance.now();
    if (plan.unchecked) return [notChecked(plan.unchecked)];
    if (!definition) return [incompleteWarnings()];
    const metricNames = new Set(definition.metrics?.map(({ name }) => name));
    const requested = columns.filter(
      (column) =>
        column.modelId === undefined &&
        (!column.adhoc || !column.isMeasure) &&
        metricNames.has(column.fieldName),
    );
    const fields = new Set([...plan.filters, ...plan.breakdowns]);
    const relationships =
      requested.length && fields.size
        ? datasetJoins.read(dataset, sync)
        : undefined;
    if (relationships && !relationships.finished) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          relationships.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(
              resolve,
              Math.max(0, WARNING_BUDGET_MS - (performance.now() - started)),
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    const warnings = new Map<string, QueryWarning>();
    const add = (warning: QueryWarning & { field: string; metric: string }) =>
      warnings.set(
        JSON.stringify([warning.code, warning.field, warning.metric]),
        warning,
      );
    const incomplete = !!relationships && !relationships.finished;
    let scoped = !!relationships?.finished && !relationships.value;
    const state = { refused: false };
    const adhocMeasures = plan.measures.some(
      (measure) => !metricNames.has(measure.replace(/^\w+\s*:\s*/, "")),
    );
    // A filter that misses this metric may still change it through another one
    // here (`mayShareDays`), if it reaches that one. A breakdown is not
    // concerned: its warning rests on the values the answer holds.
    const names = new Set(requested.map(({ fieldName }) => fieldName));
    let shared: boolean | undefined;
    const sharing = new Map<string, boolean>();
    const daysShared = (field: string) => {
      if (!check || !relationships.uncatalogued?.length) return false;
      if (adhocMeasures) return true;
      shared ??= check.mayShareDays([...names]);
      if (!shared) return false;
      let reached = sharing.get(field);
      if (reached === undefined) {
        reached = [...names].some(
          (name) => decided(name, field)?.reaches !== false,
        );
        sharing.set(field, reached);
      }
      return reached;
    };
    // Decided from definitions and relationships alone: no compile reaches anfra.
    const check =
      relationships?.value &&
      filterCheck(
        definition,
        relationships.value,
        relationships.fields ?? new Map(),
        relationships.uncatalogued,
        {
          filters: [
            ...plan.filters,
            ...narrowedBy(undefined, catalog.rowRules?.(dataset)),
          ],
          // The dataset's own dimension has no model to find it by.
          breakdowns:
            columns.filter(
              ({ isMeasure, fieldName }) =>
                !isMeasure && !metricNames.has(fieldName),
            ).length > plan.breakdowns.size
              ? "unknown"
              : [...plan.breakdowns],
        },
      );
    const answers = new Map<string, Map<string, boolean | undefined>>();
    const decided = (
      metric: string,
      field: string,
      by: "reaches" | "splits" = "reaches",
    ) => {
      if (!check) return undefined;
      const asked = `${by} ${metric}`;
      const known =
        answers.get(asked) ?? new Map<string, boolean | undefined>();
      answers.set(asked, known);
      if (!known.has(field)) known.set(field, check[by](metric, field));
      const reaches = known.get(field);
      if (reaches === undefined) state.refused = true;
      return reaches === undefined ? undefined : { reaches };
    };
    for (const column of requested) {
      const metric = column.fieldName;
      const scope = metricSources(definition, metric, relationships?.fields);
      const fanOuts = new Map<string, ReturnType<typeof fanOutOnPath>>();
      for (const field of plan.filters) {
        const decision = decided(metric, field);
        if (!decision) continue;
        if (decision.reaches) {
          if (!relationships?.value) continue;
          if (scope.overrides) {
            scoped = true;
            continue;
          }
          const source = field.slice(0, field.indexOf("."));
          let fanOut = fanOuts.get(source);
          if (fanOut === undefined) {
            fanOut = fanOutOnPath(relationships.value, source, scope.models);
            fanOuts.set(source, fanOut);
          }
          if (fanOut) {
            const { from, to, cardinality } = fanOut;
            const key = `${to.model}.${to.field}`;
            const relationship = `${from.model}.${from.field} ${cardinality === "many_to_one" ? ">" : "-"} ${key}`;
            add({
              code: "filter_applied_through_relationship",
              field,
              metric,
              relationship,
              message: `${field} reaches ${metric} only through ${relationship}. It keeps ${key} values that have a match, not only the rows that match.`,
              suggestion: `Read ${metric} for the whole ${key} value, or filter on a field of a model it reads.`,
            });
          }
          continue;
        }
        if (daysShared(field)) {
          scoped = true;
          continue;
        }
        add({
          code: "filter_not_applied",
          field,
          metric,
          suggestion: `${field} does not filter ${metric}. Remove it, or query a metric whose population this field affects.`,
        });
      }
      for (const field of plan.breakdowns) {
        const decision = decided(metric, field, "splits");
        if (!decision || decision.reaches) continue;
        if (!relationships?.value) continue;
        if (scope.regrouped) {
          scoped = true;
          continue;
        }
        if (repeats(column.name))
          add({
            code: "breakdown_not_applied",
            field,
            metric,
            suggestion: `Remove ${field} for ${metric}, or query a metric whose population this field affects.`,
          });
      }
    }
    if (state.refused) scoped = true;
    const answer: QueryWarning[] = [...warnings.values()];
    if (incomplete) answer.push(incompleteWarnings());
    if (scoped)
      answer.push(
        notChecked(
          "Combined-field expressions, metric definitions the api cannot read (such as keep_grains, dimensionalize or of_all of a whole model), a field that could reach a metric only through a many-to-many join, metrics with different joins in one query, more columns and filters than one check covers, a metric that lists, ranks or shares out rows beside a breakdown, another filter or a row rule, dataset-defined dimensions, missing dependency metadata and overridden relationship paths are not checked.",
        ),
      );
    if (fields.size && adhocMeasures)
      answer.push(
        notChecked(
          "Only dataset metrics requested by name are checked for filters and breakdowns that miss them. Ad hoc expressions and model measures are not.",
        ),
      );
    return answer;
  }

  /** What the audit log calls the dataset a request named, when that is not a name at all. */
  const named = (name: string) =>
    NAME.test(name)
      ? { id: name, dataset: name }
      : { id: invalidName(name), dataset: undefined };

  /** Writes the one row of a request that goes no further, then throws what it answers. */
  async function refuse(
    principal: Principal,
    requestId: string,
    action: DatasetAction,
    name: string,
    reason: string,
    answer: ServiceError,
    log: AuditLog = audit,
  ): Promise<never> {
    const { id, dataset } = named(name);
    await log.record({
      principal,
      requestId,
      action,
      resource: { kind: "dataset", id },
      ...(dataset !== undefined && { dataset }),
      decision: "deny",
      reason,
      status: answer.code,
      ...(answer.cause !== undefined && { error: auditError(answer.cause) }),
    });
    throw auditedAs(answer, requestId);
  }

  async function takeRate(
    principal: Principal,
    deny: (reason: string, error: ServiceError) => Promise<never>,
    overRest = false,
  ) {
    const { pageQuestions } = deps;
    const questioner =
      overRest && pageQuestions !== undefined
        ? pageQuestioner(principal)
        : undefined;
    let taken: Awaited<ReturnType<RateLimiter["take"]>>;
    try {
      taken =
        questioner !== undefined && pageQuestions !== undefined
          ? await pageQuestions.take(questioner, "query", "dataset_query")
          : await limiter.take(
              principal.alert_test?.actor ?? principal,
              "query",
              "dataset_query",
            );
    } catch (cause) {
      return deny("rate_limit_unavailable", unavailable(cause));
    }
    if (!taken.allowed)
      return deny(
        "rate_limited",
        new ServiceError(
          429,
          "rate_limited",
          `Rate limited. Retry after ${String(taken.retryAfter)} s.`,
          taken.retryAfter,
        ),
      );
  }

  /**
   * Counts the request against the principal's limit, then lets it through when
   * principal may do action to the dataset, and writes that decision. Anfra is
   * called only after this returns (docs/security/threat_model.md, B3). A
   * missing dataset takes the same path, Cerbos call included, so it answers in
   * the same time as a hidden one, and with the same ServiceError.
   */
  async function decide(
    principal: Principal,
    requestId: string,
    action: DatasetAction,
    name: string,
    auditAction: DatasetAction = action,
    counted = false,
    /** Where the decision row goes; queryDataset's carries its link row. */
    log: AuditLog = audit,
    /**
     * Given, the allow row's write is only begun on it, and the caller waits
     * on its written() before anfra is called (queryDataset).
     */
    begun?: QueryLog,
    /** A page or goals read's shared row policy check (readShare). */
    rowPolicy: (dataset: string) => Promise<boolean> = rowPolicyMatches,
    /** A question of the query route (takeRate). */
    overRest = false,
  ): Promise<void> {
    const deny = (reason: string, answer: ServiceError) =>
      refuse(principal, requestId, auditAction, name, reason, answer, log);
    if (!counted) await takeRate(principal, deny, overRest);

    let reason: string;
    try {
      const attr = NAME.test(name) ? await catalog.attributes(name) : null;
      const resource: AccessResource = {
        kind: "dataset",
        id: named(name).id,
        attr: attr ?? {},
      };
      const [allowed] = await authorizer.authorize(
        principal,
        action === "describe" ? "describe" : "query",
        [resource],
      );
      if (
        attr !== null &&
        allowed === true &&
        (action === "describe" || (await rowPolicy(name)))
      ) {
        const decided: AuditEvent = {
          principal,
          requestId,
          action: auditAction,
          resource: { kind: "dataset", id: name },
          dataset: name,
          decision: "allow",
          status: "decided",
        };
        // A begun row is written while the masking reads run; the request
        // spends audit time only once it waits on written().
        if (begun)
          untimed(() => {
            begun.begin(decided);
          });
        else await log.record(decided);
        return;
      }
      reason = attr === null ? "not_found" : "policy";
    } catch (error) {
      if (error instanceof AuditUnavailable) throw error;
      // Cerbos, or the catalog behind it, could not say: refused, not allowed.
      const failure =
        error instanceof AuthorizerUnavailable
          ? "authorizer_unavailable"
          : error instanceof DuplicateResource
            ? "duplicate_resource"
            : "catalog_unavailable";
      return deny(failure, unavailable(error));
    }
    return deny(
      reason,
      notFound(auditAction === action ? "dataset_not_found" : "not_found"),
    );
  }

  /** A locked column's refusal, naming only the models this reader may see. */
  const namedFor = (error: unknown, principal: Principal) =>
    nameRefusal(error, () =>
      namesFor({ pool, authorizer, catalog }, principal),
    );

  /** Runs one engine call and records its result under the request's id, or records why it failed. */
  async function engineCall<T>(
    principal: Principal,
    requestId: string,
    event: Omit<AuditEvent, "principal" | "requestId" | "decision">,
    call: () => Promise<T>,
    describeResult: (result: T) => Partial<AuditEvent> = () => ({}),
    signal?: AbortSignal,
    /**
     * Where the result row goes, and, given `handOff`, who waits for it:
     * the call returns once the row is begun and `handOff` holds its commit.
     */
    resultRow?: {
      log: AuditLog;
      handOff?: (written: Promise<void>) => void;
    },
  ): Promise<T> {
    const log = resultRow?.log ?? audit;
    const started = performance.now();
    const took = () => Math.round(performance.now() - started);
    let result: { value: T } | undefined;
    try {
      result = { value: await call() };
    } catch (cause) {
      const error = await namedFor(cause, principal);
      const answer = engineFailure(error, principal);
      await log.record({
        ...event,
        principal,
        requestId,
        decision: "allow",
        durationMs: took(),
        status: answer.code,
        error: auditError(error),
      });
      if (
        principal.kind !== "anonymous" &&
        error instanceof Error &&
        error.name === "AbortError"
      )
        throw error;
      if (
        principal.kind === "anonymous" &&
        answer.code === "engine_unavailable"
      )
        throw error;
      throw auditedAs(answer, requestId);
    }
    const summary = describeResult(result.value);
    const discard = () => {
      result = undefined;
    };
    if (signal?.aborted) discard();
    else signal?.addEventListener("abort", discard, { once: true });
    const written = log.record({
      ...event,
      ...summary,
      principal,
      requestId,
      decision: "allow",
      durationMs: took(),
      status: "ok",
    });
    // Handed on only while the result is still wanted: an aborted call
    // waits for its row here and throws below, as it always has.
    if (resultRow?.handOff !== undefined && signal?.aborted !== true) {
      // The caller sends nothing of the result before this commits.
      void written.catch(() => undefined);
      resultRow.handOff(written);
      signal?.removeEventListener("abort", discard);
    } else
      await written.finally(() =>
        signal?.removeEventListener("abort", discard),
      );
    const completed = result;
    signal?.throwIfAborted();
    return completed.value;
  }

  async function authorizedResult(
    principal: Principal,
    requestId: string,
    id: string,
    action: DatasetAction,
    chargeRate = true,
  ) {
    const resourceId = z.uuid().safeParse(id).success ? id : invalidName(id);
    if (chargeRate && principal.via !== "download_link")
      await takeRate(principal, async (reason, error) => {
        await audit.record({
          principal,
          requestId,
          action,
          resource: {
            kind: "query_result",
            id: resourceId,
          },
          decision: "deny",
          reason,
          status: error.code,
        });
        throw auditedAs(error, requestId);
      });
    const metadata =
      resourceId === id
        ? (
            await pool.query<{
              dataset: string;
              publication_xid: string | null;
              columns: StoredColumn[];
              row_scope: string | null;
              masking: StoredMasking | null;
            }>(
              "select dataset, columns,row_scope,masking,publication_xid from query_result where id = $1 and principal_kind = $2 and principal_id = $3 and (expires_at > now() or (publication_xid is not null and created_at > now()-interval '15 minutes'))",
              [id, principal.kind, principal.id],
            )
          ).rows[0]
        : undefined;
    if (
      metadata === undefined ||
      metadata.row_scope !==
        rowScopeFingerprint(catalog, principal, metadata.dataset)
    ) {
      await audit.record({
        principal,
        requestId,
        action,
        resource: {
          kind: "query_result",
          id: resourceId,
        },
        decision: "deny",
        status: "not_found",
        reason: "not_found",
      });
      throw notFound("not_found");
    }
    try {
      await decide(
        principal,
        requestId,
        "query",
        metadata.dataset,
        action,
        true,
      );
    } catch (error) {
      await audit.record({
        principal,
        requestId,
        action,
        resource: { kind: "query_result", id },
        dataset: metadata.dataset,
        decision: "deny",
        rows: 0,
        bytes: 0,
        status: error instanceof ServiceError ? error.code : "unavailable",
      });
      throw error instanceof ServiceError ? auditedAs(error, requestId) : error;
    }
    // The stored answer's tags, decided again for this reader. A tag it shows
    // in the clear that is masked for the reader now refuses the read; the
    // stored values are never masked again.
    let masking: Awaited<ReturnType<typeof recheckStoredMasking>>;
    try {
      masking = await recheckStoredMasking({
        db: pool,
        authorizer,
        principal,
        stored: metadata.masking,
        columns: metadata.columns,
        refusal: STORED_RESULT_REFUSAL,
        unavailable,
      });
    } catch (cause) {
      const error = await namedFor(cause, principal);
      const refused =
        error instanceof ServiceError ? error : unavailable(error);
      await audit.record({
        principal,
        requestId,
        action,
        resource: { kind: "query_result", id },
        dataset: metadata.dataset,
        decision: "deny",
        rows: 0,
        bytes: 0,
        status: refused.code,
        ...(error instanceof StoredMaskingChanged && {
          reason: "stored_result_masking_changed",
          masking: error.audit,
        }),
      });
      throw auditedAs(refused, requestId);
    }
    return { ...metadata, masking };
  }

  async function owned(
    principal: Principal,
    requestId: string,
    id: string,
    action: DatasetAction,
    options?: {
      signal?: AbortSignal;
      refreshPrincipal?: () => Promise<Principal | undefined>;
    },
  ) {
    const metadata = await authorizedResult(principal, requestId, id, action);
    if (!metadata.publication_xid) return metadata;
    let failure: unknown;
    try {
      await waitForPublication(pool, id, principal, options?.signal);
    } catch (error) {
      failure = error;
    }
    options?.signal?.throwIfAborted();
    try {
      if (options?.refreshPrincipal) {
        const fresh = await options.refreshPrincipal();
        if (!fresh || JSON.stringify(fresh) !== JSON.stringify(principal))
          throw notFound("not_found");
      }
    } catch (error) {
      const refused =
        error instanceof ServiceError
          ? error
          : error instanceof HTTPException &&
              (error.status === 401 || error.status === 403)
            ? notFound("not_found")
            : unavailable(error);
      await audit.record({
        principal,
        requestId,
        action,
        resource: { kind: "query_result", id },
        decision: "deny",
        rows: 0,
        bytes: 0,
        status: refused.code,
      });
      throw refused;
    }
    // A withdrawn grant must also hide terminal, pending and missing-job statuses.
    const current = await authorizedResult(
      principal,
      requestId,
      id,
      action,
      false,
    );
    if (current.publication_xid) {
      const refused =
        failure instanceof ServiceError ? failure : unavailable(failure);
      await audit.record({
        principal,
        requestId,
        action,
        resource: { kind: "query_result", id },
        dataset: current.dataset,
        decision: "deny",
        rows: 0,
        bytes: 0,
        status: refused.code,
      });
      throw refused;
    }
    return current;
  }
  async function page(
    principal: Principal,
    id: string,
    input: PageInput,
  ): Promise<QueryPage> {
    const result = await results.page(id, principal, {
      cursor: input.cursor,
      pageSize: input.page_size ?? 100,
      sort: input.sort,
    });
    if (result === undefined) throw notFound("not_found");
    const columns = (
      await pool.query<{ columns: StoredColumn[] }>(
        "select columns from query_result where id = $1 and principal_kind = $2 and principal_id = $3",
        [id, principal.kind, principal.id],
      )
    ).rows[0]?.columns;
    if (columns === undefined) throw notFound("not_found");
    return formatPage(
      principal,
      id,
      result.totalRows,
      result.nextCursor,
      columns,
      result.columns.map((column) => column.name),
      result.rows,
    );
  }

  function formatPage<Id extends string | null>(
    principal: Principal,
    id: Id,
    totalRows: number,
    nextCursor: string | null,
    columns: StoredColumn[],
    fields: string[],
    records: QueryPage["result"]["records"],
  ): QueryPage<Id> {
    const maskedFields = columns.flatMap(
      (column) => column.masked_fields ?? [],
    );
    try {
      validateQueryRows(
        columns.map((column) => column.query_column),
        {
          fields,
          records,
        },
        "stored page",
      );
    } catch (error) {
      throw engineFailure(error, principal);
    }
    return {
      result_id: id,
      total_rows: totalRows,
      next_cursor: nextCursor,
      columns: columns.map((column) => column.query_column),
      result: {
        fields,
        records,
      },
      ...(maskedFields.length > 0 && { masked_fields: maskedFields }),
    };
  }

  const implementation: Omit<
    QueryService,
    "queryDataset" | "queryPageDataset" | "readAuditFailure"
  > & {
    queryDataset(
      principal: Principal,
      input: QueryInput,
      options?: QueryOptions,
      inline?: boolean,
    ): Promise<QueryAnswer<string | null>>;
  } = {
    weekStarts: engine.weekStarts,
    rowRuled: (dataset) => (catalog.rowRules?.(dataset) ?? []).length > 0,
    async warmDefinitions(datasets = definitionsWarmed) {
      definitionsWarmed = datasets;
      if (datasets.length === 0 || definitionsStopped.signal.aborted) return 0;
      const sync = await latestSync();
      let kept = 0;
      for (const dataset of datasets) {
        if (governedKept.get(dataset)?.sync !== sync) {
          const read = await readDefinitions(dataset, sync);
          if (read.definition === undefined) {
            // anfra may be down: the rest wait for the next call, which asks
            // for this one last, so one broken dataset holds up no other.
            definitionsWarmed = [
              ...datasets.filter((each) => each !== dataset),
              dataset,
            ];
            break;
          }
        }
        kept += 1;
      }
      return kept;
    },
    stopWarmingDefinitions() {
      definitionsStopped.abort();
    },
    async definitionOf(dataset, signal) {
      return (await governedMetricNames(dataset, signal)).definition;
    },
    forgetDefinitions() {
      governedKept.clear();
      // A read in flight answers those who wait for it and is not kept.
      governedReads.clear();
      definitionsSeen += 1;
      definitionSql.clear();
    },
    async measureGroups(dataset, signal) {
      const { definition } = await governedMetricNames(dataset, signal);
      // A slow read says nothing: the query's own check asks again.
      signal.throwIfAborted();
      // Nobody can tell, and that check could not either.
      if (definition === undefined)
        return (measures) => [...new Set(measures)].map((each) => [each]);
      if (!switchesJoins(definition))
        return (measures) => [[...new Set(measures)]];
      const joins = datasetJoins.read(dataset);
      await untilAborted(joins.done, signal);
      const models = new Set(definition.models?.map(({ name }) => name));
      const rules = narrowedBy(undefined, catalog.rowRules?.(dataset));
      return (measures, fields) => {
        const distinct = [...new Set(measures)];
        const budget = new WorkBudget(LISTS_WORK);
        const shared = fieldsNamed(
          [...fields, ...rules].map((field) => scanWarningText(field).source),
          models,
        );
        try {
          const listsOf = measureLists(definition, joins, shared, budget);
          return listGroups(distinct, listsOf, "apart", budget);
        } catch (error) {
          if (error instanceof WorkSpent) return distinct.map((each) => [each]);
          throw error;
        }
      };
    },
    async fieldsMissed(principal, dataset, metrics, fields, signal) {
      if (metrics.length === 0 || fields.length === 0) return [];
      const relationships = datasetJoins.read(dataset);
      const [{ definition }] = await Promise.all([
        governedMetricNames(dataset, signal),
        untilAborted(relationships.done, signal),
      ]);
      const joins = relationships.value;
      if (definition === undefined || joins === undefined) {
        logger.warn("Could not check which filters reach a page's figures", {
          dataset,
        });
        return [];
      }
      const dimensions = relationships.fields ?? new Map<string, null>();
      const check = filterCheck(
        definition,
        joins,
        dimensions,
        relationships.uncatalogued,
        // A page's blocks split their figures in many ways: by a chart's date, a
        // map's points, a table's columns.
        { breakdowns: "unknown" },
      );
      const reaches = new Map(
        metrics.map((metric) => [
          metric,
          fields.map((field) => check.reaches(metric, field)),
        ]),
      );
      // Two of the page's figures may share a query, and with it their days.
      const shared = check.mayShareDays(metrics);
      const missesAll = fields.map(
        (_, at) => ![...reaches.values()].some((each) => each[at] !== false),
      );
      const missed = metrics.flatMap((metric) => {
        // The same for every field of one model.
        const picks = new Map<string, boolean>();
        const picksOnly = (field: string) => {
          const source = field.slice(0, field.indexOf("."));
          const known =
            picks.get(source) ??
            picksDays(definition, joins, dimensions, metric, field);
          picks.set(source, known);
          return known;
        };
        return fields
          .filter((field, at) => {
            const reached = reaches.get(metric)?.[at];
            return (
              (reached === false && (!shared || missesAll[at])) ||
              (reached === true && picksOnly(field))
            );
          })
          .map((field) => ({ metric, field }));
      });
      if (missed.length === 0) return [];
      const asked = [...new Set(missed.map(({ field }) => field))];
      const hidden = await (async () => {
        const kept = await placements("", await readRunsInForce(pool));
        const tags = await readSnapshot(pool, (db) =>
          dimensionTags(db, asked, kept),
        );
        return (await hiddenFields(authorizer, principal, asked, tags)).hidden;
      })().catch((error: unknown) => {
        logger.warn("Could not check which fields a page may name", {
          dataset,
          error: error instanceof Error ? error.name : typeof error,
        });
        return new Set(asked);
      });
      const helpers = new Set(
        definition.metrics
          ?.filter((each) => each.hidden)
          .map(({ name }) => name),
      );
      return missed.map((each) => ({
        ...each,
        named: !hidden.has(each.field),
        hidden: helpers.has(each.metric),
      }));
    },
    metricWithholding(principal) {
      const tags = readTagDecisions(authorizer, principal, tagPolicies);
      const runs = readRunsInForceOnce(pool);
      // The read's withheld lookups share one validated catalog per dataset.
      const request = {};
      const refused: {
        dataset: string;
        metric: string;
        error: ServiceError;
      }[] = [];
      // Not withheld: the query is decided like every other.
      const failed = (error: unknown) => {
        logger.warn("A page read could not look up a withheld metric", {
          error: error instanceof Error ? error.name : typeof error,
          ...(error instanceof ServiceError && { code: error.code }),
        });
      };
      // A dataset the reader may not query, or whose row policy is not the
      // published one, is the query's own to refuse, so a withheld metric's
      // audit row says allow only where that query's would.
      const decided = new Map<string, Promise<boolean>>();
      const matches = rowPolicyOnce();
      const mayQuery = (dataset: string) => {
        let allowed = decided.get(dataset);
        if (allowed === undefined) {
          allowed = (async () => {
            const attr = await catalog.attributes(dataset);
            if (attr === null) return false;
            const [answer] = await authorizer.authorize(principal, "query", [
              { kind: "dataset", id: dataset, attr },
            ]);
            return answer === true && (await matches(dataset));
          })().catch((error: unknown) => {
            failed(error);
            return false;
          });
          decided.set(dataset, allowed);
        }
        return allowed;
      };
      return {
        async withheld(dataset, metric) {
          let runsInForce: RunsInForce;
          try {
            runsInForce = await runs.before();
          } catch (error) {
            failed(error);
            return null;
          }
          const error = await withheldMetric(
            {
              placements,
              db: pool,
              authorizer,
              ...(tagPolicies !== undefined && { policies: tagPolicies }),
              principal,
              runsInForce,
              request,
              decisions: tags,
            },
            dataset,
            metric,
            failed,
          );
          if (error === null || !(await mayQuery(dataset))) return null;
          refused.push({ dataset, metric, error });
          return error;
        },
        async record(requestId) {
          const rows = Map.groupBy(refused.splice(0), ({ dataset, error }) =>
            JSON.stringify([dataset, error.code, error.value]),
          );
          if (rows.size === 0) return;
          await guardAudit(() =>
            recordEach(
              audit,
              [...rows.values()].flatMap(([first, ...rest]) =>
                first === undefined
                  ? []
                  : [
                      {
                        principal,
                        requestId,
                        action: "query",
                        resource: { kind: "dataset", id: first.dataset },
                        dataset: first.dataset,
                        metrics: [first, ...rest].map(({ metric }) => metric),
                        decision: "allow" as const,
                        status: first.error.code,
                        masking: {
                          unmasked: [],
                          masked: [String(first.error.value)],
                        },
                      },
                    ],
              ),
            ),
          );
        },
        adopt(prepaid) {
          // Only the read's own receipt, for its own reader, before any of
          // its queries made a share of their own.
          if (
            prepaidReads.get(prepaid)?.principal !== principal ||
            readShares.has(prepaid)
          )
            return;
          readShares.set(prepaid, {
            runs: readRunsInForceOnce(pool),
            tags,
            sync: latestSyncOnce(),
            rowPolicy: rowPolicyOnce(),
          });
        },
      };
    },
    metricReading: (principal, dataset, metric) =>
      readMetricValue(principal, dataset, metric),
    async warmTagCatalogs(datasets = placements.kept()) {
      if (datasets.length === 0) return 0;
      const runs = await readRunsInForce(pool);
      let read = 0;
      for (const dataset of datasets) {
        try {
          await placements(dataset, runs);
          read += 1;
        } catch {
          // Not kept: the dataset's next reader reads it and meets the error.
        }
      }
      if (read < datasets.length)
        throw new Error(
          `${String(datasets.length - read)} of ${String(datasets.length)} tag catalogs could not be read`,
        );
      return read;
    },
    readQueryPage: (
      principal,
      id,
      input,
      {
        responseSignal,
        refreshPrincipal,
        answerMaxBytes,
        answerEnvelopeBytes = 0,
        prepareAnswer,
      } = {},
    ) =>
      guardAudit(async () => {
        const requestId = randomUUID();
        const metadata = await owned(
          principal,
          requestId,
          id,
          "read_query_result",
          { signal: responseSignal, refreshPrincipal },
        );
        const event = {
          action: "read_query_result",
          resource: { kind: "query_result", id },
          dataset: metadata.dataset,
          ...(metadata.masking && { masking: metadata.masking }),
        };
        let release: (() => void) | undefined;
        try {
          return await engineCall(
            principal,
            requestId,
            event,
            async () => {
              let answer = await page(principal, id, input);
              const bytes = () => {
                const wire = JSON.stringify(answer);
                return (
                  Buffer.byteLength(wire) +
                  Buffer.byteLength(JSON.stringify(wire)) +
                  answerEnvelopeBytes +
                  1024
                );
              };
              while (
                answerMaxBytes === QUERY_MCP_MAX_BYTES &&
                bytes() > answerMaxBytes &&
                answer.result.records.length > 1
              ) {
                answer = await page(principal, id, {
                  ...input,
                  page_size: Math.max(
                    1,
                    Math.floor(answer.result.records.length / 2),
                  ),
                });
              }
              if (
                answerMaxBytes === QUERY_MCP_MAX_BYTES &&
                bytes() > answerMaxBytes
              )
                throw new AnswerTooLarge(bytes(), answerMaxBytes);
              answers.set(answer, {
                principal: `${principal.kind}:${principal.id}`,
                sizing: new WeakRef(answer),
                page: true,
                mcp: answerMaxBytes === QUERY_MCP_MAX_BYTES,
                dropped: (code) =>
                  audit.record({
                    ...event,
                    principal,
                    requestId,
                    decision: "deny",
                    status: code,
                  }),
              });
              release = prepareAnswer
                ? await prepareAnswer(answer, responseSignal)
                : bufferQueryAnswer(
                    answer,
                    Buffer.byteLength(JSON.stringify(answer)),
                    responseSignal,
                  );
              return answer;
            },
            (result) => ({
              rows: result.result.records.length,
              bytes: Buffer.byteLength(JSON.stringify(result)),
            }),
            responseSignal,
          );
        } catch (error) {
          release?.();
          throw error;
        }
      }),
    downloadQueryResult: (principal, id, options) =>
      guardAudit(async () => {
        const requestId = randomUUID();
        const metadata = await owned(
          principal,
          requestId,
          id,
          "download_query_result",
          options,
        );
        const event = {
          principal,
          requestId,
          action: "download_query_result",
          resource: { kind: "query_result", id },
          dataset: metadata.dataset,
          decision: "allow" as const,
          ...(metadata.masking && { masking: metadata.masking }),
        };
        let source: AsyncIterator<Uint8Array>;
        let first: IteratorResult<Uint8Array>;
        try {
          const csv = await results.csv(id, principal);
          if (csv === undefined) throw notFound("not_found");
          source = csv.body[Symbol.asyncIterator]();
          first = await source.next();
        } catch (error) {
          await audit.record({
            ...event,
            status: engineFailure(error).code,
            rows: 0,
            bytes: 0,
          });
          throw auditedAs(engineFailure(error), requestId);
        }
        let rows = 0,
          bytes = 0,
          complete = false,
          closed = false;
        const close = async () => {
          if (closed) return;
          closed = true;
          try {
            await source.return?.();
          } finally {
            await audit.record({
              ...event,
              rows,
              bytes,
              status: complete ? "ok" : "interrupted",
            });
          }
        };
        const body = (async function* () {
          try {
            if (!first.done) {
              bytes += first.value.byteLength;
              yield first.value;
            }
            for (;;) {
              const chunk = await source.next();
              if (chunk.done) {
                complete = true;
                break;
              }
              let quoted = false;
              for (const character of Buffer.from(chunk.value).toString(
                "utf8",
              )) {
                if (character === '"') quoted = !quoted;
                if (character === "\n" && !quoted) rows++;
              }
              bytes += chunk.value.byteLength;
              yield chunk.value;
            }
          } finally {
            await close();
          }
        })();
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => body.next(),
            return: async () => {
              await close();
              return body.return();
            },
          }),
        };
      }),
    responseContext: (principal, requestId = randomUUID(), item) => {
      const context = {};
      answers.set(context, {
        principal: `${principal.kind}:${principal.id}`,
        dropped: (code) =>
          audit.record({
            principal,
            requestId,
            action: "query_response",
            resource: {
              kind: "query_response",
              id:
                item?.rpcId === undefined
                  ? "rest"
                  : `mcp:${typeof item.rpcId}:${/^[A-Za-z0-9_-]{1,64}$/.test(String(item.rpcId)) ? String(item.rpcId) : invalidName(String(item.rpcId))}`,
            },
            ...(item?.input && {
              dataset: named(item.input.dataset).dataset,
              aqlHash: queryHash(item.input.aql, item.input.input),
            }),
            decision: "deny",
            status: code,
          }),
      });
      return context;
    },
    describeDataset: (principal, name) =>
      guardAudit(async () => {
        const requestId = randomUUID();
        await decide(principal, requestId, "describe", name);
        return engineCall(
          principal,
          requestId,
          {
            action: "describe",
            resource: { kind: "dataset", id: name },
            dataset: name,
          },
          async () => {
            const { object } = await engine.show({ dataset: name });
            if (object.kind !== "dataset")
              throw new Error(
                "anfra answered with something other than the dataset",
              );
            const allowed = await visibleDatasets(
              authorizer,
              catalog,
              principal,
            );
            const client = await pool.connect().catch((cause: unknown) => {
              throw unavailable(cause);
            });
            let text: Awaited<ReturnType<typeof metricText>>;
            let dimensions: Map<string, NodeAttrs>;
            try {
              await client.query(
                "begin isolation level repeatable read read only",
              );
              text = await metricText(client, [allowed, []]);
              const { rows } = await client.query<{
                id: string;
                attrs: unknown;
              }>(
                "select id, attrs from catalog_node where kind = 'dimension' and $1 = any(datasets)",
                [name],
              );
              dimensions = new Map(
                rows.map(({ id, attrs }) => [id, nodeAttrs.parse(attrs)]),
              );
            } catch (cause) {
              throw unavailable(cause);
            } finally {
              await client.query("rollback").then(
                () => {
                  client.release();
                },
                (cause: unknown) => {
                  client.release(
                    cause instanceof Error ? cause : new Error(String(cause)),
                  );
                },
              );
            }

            // As the catalog's lists give it: the summary alone of a dimension
            // one dataset declares, and nothing of one the catalog lacks.
            const fieldText = (id: string, description: string | undefined) => {
              const attrs = dimensions.get(id);
              if (attrs === undefined) return undefined;
              if (!isOneDatasetsDimension({ kind: "dimension" }, attrs))
                return text(description ?? null, id) ?? undefined;
              const summary = text(attrs.summary, id);
              return summary === null ? undefined : cutToSummary(summary);
            };
            return {
              ...object,
              description:
                text(object.description ?? null, `dataset:${name}`) ??
                undefined,
              models: object.models?.map((model) => ({
                ...model,
                description:
                  text(model.description ?? null, `model:${model.name}`) ??
                  undefined,
                fields: model.fields.map((field) => ({
                  ...field,
                  description: fieldText(
                    `dimension:${model.name}.${field.name}`,
                    field.description,
                  ),
                  definition:
                    text(
                      field.definition ?? null,
                      `model:${model.name}`,
                      "aql",
                    ) ?? undefined,
                })),
              })),
              metrics: object.metrics?.map((metric) => {
                // Withheld whole, as getMetric withholds it: the per-name
                // replacement would still show the arrangement.
                const shown = describedMetricTexts(
                  text,
                  `metric:${name}.${metric.name}`,
                  metric.description ?? null,
                  metric.definition ?? null,
                );
                return {
                  ...metric,
                  definition: shown.aql ?? undefined,
                  description: shown.description ?? undefined,
                };
              }),
            };
          },
        );
      }),

    queryDataset: (
      principal,
      { dataset, aql, limit, page_size, sort, input },
      {
        requestId: parentRequestId,
        responseSignal,
        answerMaxBytes = QUERY_REST_MAX_BYTES,
        answerEnvelopeBytes = 0,
        prepareAnswer,
        sourceCheck,
        onMasking,
        rowsBehind,
        fromGit,
        tally,
        keepRows,
        overRest,
        prepaid,
        okWritten,
        anfraGate,
        boundByExport,
        rowScopeCheck,
        totalsFromAnyRow,
        place,
        publishInBackground = false,
        resultWriters,
      } = {},
      inline = false,
    ) =>
      guardAudit(async () => {
        // A page export reads only its own datasets, and in them only the
        // periods it pins there (docs/security/threat_model.md, page exports).
        const scope = principal.page_export;
        if (scope !== undefined && !exportDatasets(scope).has(dataset))
          throw outsideExport(
            dataset,
            "A page export queries only its blocks', records' and alerts' own datasets.",
          );
        const unpinned =
          spendRowScopeCheck(rowScopeCheck, principal, dataset, aql) ||
          (boundByExport === "alert_receipt" && sourceCheck !== undefined);
        if (!unpinned)
          input = exportScopedInput(
            principal,
            dataset,
            input,
            typeof boundByExport === "object"
              ? { aql, metrics: boundByExport.waterfall }
              : boundByExport === "entity"
                ? { aql, entity: true }
                : undefined,
          );
        const requestId = randomUUID();
        // SQL evidence keys each execution by its own ID. Link aggregate reads
        // without collapsing their queries onto that unique key. The link row
        // is written with the query's decision row, in one statement, before
        // anfra is called; a query refused before its decision writes it alone.
        // A page or goals read's rows go out together (batchedAuditLog).
        const rowLog = readLog(prepaid, principal);
        const log = withLeading(
          rowLog,
          parentRequestId === undefined
            ? undefined
            : {
                principal,
                requestId: parentRequestId,
                action: "link_query",
                resource: { kind: "query_request", id: requestId },
                decision: "allow",
                status: "linked",
              },
        );
        const deadline = AbortSignal.any([
          AbortSignal.timeout(
            principal.kind === "anonymous"
              ? ANONYMOUS_LIMITS.deadlineMs
              : engine.timeoutMs,
          ),
          ...(responseSignal ? [responseSignal] : []),
        ]);
        let leave: () => void;
        try {
          leave = enterAnonymousQuery();
        } catch (error) {
          await log.flush();
          throw error;
        }
        let release: (() => void) | undefined;
        // This request's read of an answer, which readers of its shape join,
        // and the listener that ends it with the request's deadline.
        let flightLead: AnswerFlightLead | undefined;
        let unlistenFlight: (() => void) | undefined;
        let writer: ResultWriter | undefined;
        let staged: ReturnType<typeof stageInlinePage>;
        let whole: ReturnType<typeof wholeAnswer> | undefined;
        // The read's writer slot, held until the writer's connection is free.
        let writerSlot: (() => void) | undefined;
        let storedId: string | undefined;
        let storedRows = 0,
          storedBytes = 0;
        const lease = new AbortController();
        const close = () => {
          staged?.take();
          staged = undefined;
          responseSignal?.removeEventListener("abort", close);
          lease.abort();
        };
        if (responseSignal?.aborted) close();
        else responseSignal?.addEventListener("abort", close, { once: true });
        try {
          await decide(
            principal,
            requestId,
            "query",
            dataset,
            "query",
            prepaid !== undefined &&
              prepaidReads.get(prepaid)?.principal === principal,
            log,
            log,
            readShare(prepaid, principal)?.rowPolicy,
            overRest,
          );
          const rules = resolvedRowRules(catalog, principal, dataset);
          const rowScope = rowScopeFingerprint(catalog, principal, dataset);
          const verifyPlan = rules.length
            ? (sql: string) =>
                verifyRowPlan(sql, rules, catalog.rowJoins?.(dataset) ?? [])
            : undefined;
          if (
            (principal.page_export &&
              (principal.page_export.row_scopes[dataset] ?? null) !==
                rowScope) ||
            rules.some(
              (rule) =>
                !rule.values.length ||
                rule.values.length > 1000 ||
                !rule.table ||
                !rule.column,
            )
          ) {
            await refuse(
              principal,
              requestId,
              "query",
              dataset,
              "row_scope_unavailable",
              notFound("not_found"),
              log,
            );
          }
          let metrics: string[] = [];
          const queryEvent: Omit<
            AuditEvent,
            "principal" | "requestId" | "decision"
          > = {
            action: "query",
            resource: { kind: "dataset", id: dataset },
            dataset,
            aqlHash: queryHash(aql, input),
            ...(rowsBehind !== undefined && { rowsBehind }),
          };
          let masking: QueryMasking | null = null;
          // The runs in force, read once: the masking reads their lineage,
          // and they are read again after anfra answers, so a publish or
          // rollback that begins in between refuses the answer instead of
          // serving a generation the masking was not read for. A page or
          // goals read's queries share the reads (readRunsInForceOnce).
          let inForce: RunsInForce | undefined;
          const share = readShare(prepaid, principal);
          try {
            inForce = await (share?.runs.before() ?? readRunsInForce(pool));
            masking = await requestMasking({
              placements,
              db: pool,
              authorizer,
              ...(tagPolicies !== undefined && { policies: tagPolicies }),
              principal,
              dataset,
              key: maskingKey,
              record: (decided) => {
                queryEvent.masking = decided;
              },
              unavailable,
              runsInForce: inForce,
              ...(sourceCheck !== undefined && { sourceCheck }),
              // A page or goals read's queries share one validated catalog,
              // and decide each tag once.
              ...(prepaid !== undefined && { request: prepaid }),
              ...(share !== undefined && { decisions: share.tags }),
            });
          } catch (error) {
            if (error instanceof AuditUnavailable) throw error;
            await refuse(
              principal,
              requestId,
              "query",
              dataset,
              error instanceof AuthorizerUnavailable
                ? "authorizer_unavailable"
                : "catalog_unavailable",
              // A refusal that names its run or tag (lineage-flags.ts) keeps it.
              error instanceof ServiceError && error.status === 503
                ? error
                : unavailable(error),
              log,
            );
          }
          const confirmRuns = () =>
            inForce === undefined
              ? Promise.resolve()
              : share !== undefined
                ? share.runs.confirm(inForce)
                : confirmRunsInForce(pool, inForce);
          // The native functions the dataset's own definitions name through a
          // passthrough, read with them below; none until they are read.
          let governedNatives: ReadonlySet<string> = new Set();
          /** Measures whose joins nobody could read, beside others (queryLists). */
          let listsUnread: readonly string[] | undefined;
          /** The definitions its refusals take labels from, read below. */
          let labelled: Pick<ShowDataset, "metrics"> = {};
          const checksTotals = !totalsFromAnyRow && mayLoseTotals(aql);
          /** The SQL last read for its totals, so what runs is read once. */
          let totalsRead: string | undefined;
          // Last of what a plan is held to: that no row lacks a total. It
          // names measures that share a list, so it waits until masking has
          // decided what each may show.
          const verifyTotals = async (sql: string) => {
            if (!checksTotals || sql === totalsRead) return;
            totalsRead = sql;
            let lost: Awaited<ReturnType<typeof lostTotals>>;
            try {
              lost = await lostTotals(sql, new WorkBudget(LISTS_WORK));
            } catch (error) {
              if (!(error instanceof WorkSpent)) throw error;
              lost = "unread";
            }
            if (lost === "unread") listsUnread ??= [];
            else if (lost !== undefined)
              throw measuresApart(
                writtenGroups(aql, lost),
                labelled,
                aql,
                TOTALS_RULE,
                lost.repeats,
              );
          };
          // Every plan of every project: no function that reads more than its
          // arguments, beyond what the dataset's definitions name (second
          // wall).
          const verifyFunctions = async (sql: string) => {
            // A plan too large to record is refused by its size, as the
            // evidence store refuses it, not as a plan the wall could not read.
            if (Buffer.byteLength(sql) > PLAN_MAX_BYTES)
              throw new QueryEvidenceUnavailable("query_evidence_too_large");
            const off = await planFunctionOffList(sql, governedNatives);
            if (off !== undefined) throw planFunctionRefused(off);
          };
          // A catalog with tags proves every plan: the tags its columns carry
          // are decided as it names them, and a masked one must hold. The
          // row and masking proofs refuse first, with their own codes. AQL
          // that names a passthrough is proved before anfra runs it too: the
          // stream's plan arrives only once the warehouse has run it.
          let verifyAll =
            verifyPlan || masking || passthroughCall(aql, input)
              ? async (sql: string) => {
                  await verifyPlan?.(sql);
                  await masking?.verify(sql);
                  await verifyFunctions(sql);
                }
              : undefined;
          const requestedHash = queryHash(aql, input);
          // The caller's own AQL and input, before row rules join its filters.
          const callerInput = input;
          // Row-rule values reach anfra but not the caller: an engine error
          // that quotes one names it [withheld] (semantic/engine-errors.ts).
          const withheld = rules.flatMap(({ values }) => values.map(String));
          // What the caller sent itself, without the row rules joined below:
          // the only values a data source error may quote back.
          const callerSent = JSON.stringify({
            dataset,
            aql,
            input: callerInput,
          });
          const withhold = (error: unknown): never => {
            throw error instanceof AnfraError
              ? error.withholding(withheld, callerSent)
              : error;
          };
          if (verifyPlan) {
            input ??= {
              filters: [],
              conditions: [],
              sorts: [],
              dateDrills: [],
            };
            input = {
              ...input,
              filters: [
                ...input.filters,
                ...rules.map(({ field, values }) => ({
                  field,
                  operator: "is",
                  values,
                })),
              ],
            };
          }
          // What anfra is sent, and what its SQL and answer are kept under.
          // Every check below reads `input`, the filters as they were asked.
          const sentInput = verifyPlan
            ? input
            : withOneValueConditions(
                input,
                (field) => catalog.textField?.(field) === true,
              );
          // A lone surrogate cannot be encoded for the link, and anfra would
          // have run the query before that was found out.
          if (!aql.isWellFormed())
            await refuse(
              principal,
              requestId,
              "query",
              dataset,
              "aql_not_well_formed",
              new ServiceError(
                400,
                "invalid_query",
                "The AQL holds a character that is half of a pair and is not text. Remove it and try again.",
                undefined,
                {
                  field: "aql",
                  rule: "AQL is well-formed Unicode: no unpaired surrogate (U+D800 to U+DFFF).",
                  suggestion:
                    "Replace the unpaired character with the one you meant, or delete it.",
                },
              ),
              log,
            );
          // `mb_source_` names the core's alert source check, which reads no
          // column and so carries no tag. A caller may not name it, alias
          // included; the alert service names only its own exact metric.
          const reserved = reservedSourceName(aql, callerInput, sourceCheck);
          if (reserved)
            await refuse(
              principal,
              requestId,
              "query",
              dataset,
              "reserved_source_check",
              new ServiceError(
                400,
                "reserved_source_check",
                `The name ${reserved.value} is reserved for the alert source check. Rename it and try again.`,
                undefined,
                {
                  ...reserved,
                  rule: `No field, metric, alias or input of a query may contain ${SOURCE_CHECK_PREFIX}, in any case: the core binds alerts to their served AML under that name.`,
                  suggestion: `Use a name that does not contain ${SOURCE_CHECK_PREFIX}, such as ${reserved.value.slice(SOURCE_CHECK_PREFIX.length).replace(/^[^A-Za-z]+/, "") || "value"}.`,
                },
              ),
              log,
            );
          // The decision row is written before anfra is called (rule 5).
          await timed("audit", () => log.written());
          const answer = await engineCall(
            principal,
            requestId,
            queryEvent,
            async () => {
              // Caller AQL calling a SQL passthrough function while a tag is
              // masked is refused before anfra sees a compile request.
              await masking?.passthrough(aql, callerInput);
              // A masked dimension the catalog places on no column takes the
              // columns anfra compiles it to, before this query's own plan.
              if (masking && inForce) {
                const definitions = definitionCompile(
                  dataset,
                  inForce,
                  async (probe) => {
                    const run = () =>
                      engine
                        .compile({ dataset, aql: probe, signal: deadline })
                        .catch(withhold);
                    return (
                      await (anfraGate ? anfraGate(run, deadline) : run())
                    ).sql;
                  },
                );
                await masking.place({ aql, input }, definitions.compile);
                if (definitions.fresh()) {
                  await confirmRunsInForce(pool, inForce);
                  definitions.keep();
                }
              }
              // So is one of a metric's targets where the metric's own value
              // is withheld, whatever the plan's columns carry.
              await masking?.targets(aql, callerInput, (held, metric) =>
                readMetricValue(principal, held, metric, {
                  deadline,
                  ...(inForce !== undefined && { runs: inForce }),
                  ...(share !== undefined && { decisions: share.tags }),
                  ...(prepaid !== undefined && { request: prepaid }),
                  ...(anfraGate !== undefined && { gate: anfraGate }),
                }),
              );
              // Under row rules too: native SQL may run on rows the rules
              // exclude, before they are excluded (threat model, B3).
              const native = rules.length
                ? passthroughCall(aql, callerInput)
                : undefined;
              if (native) throw rowScopedPassthrough(native);
              // Under row rules, nothing that can raise on a stored value:
              // its error, or a bare failure, would answer for a row outside
              // the rules (security review, 6 December 2026).
              const raising = rules.length
                ? rowScopedExpression(aql, callerInput)
                : undefined;
              if (raising) throw rowScopedRaising(raising);
              // For every caller: a filter's value stays a value. No check
              // reads one, so one that anfra reads as code would pass them all.
              const code = codeInValue(
                callerInput,
                (field) => catalog.textField?.(field) === true,
              );
              if (code) throw valueNotData(code);
              // For every caller: a passthrough only to a native function
              // that reads nothing but its arguments.
              // Against BOUND_PLAN_FUNCTIONS alone: the natives the dataset's
              // definitions name are theirs, never a caller's.
              const offList = passthroughOffList(aql, callerInput);
              if (offList) throw passthroughNotAllowed(offList);
              // Resolve definitions before the result writer opens a transaction.
              const { names: governed, definition } = await governedMetricNames(
                dataset,
                deadline,
                share?.sync,
              );
              deadline.throwIfAborted();
              governedNatives = datasetPassthroughNatives(definition);
              labelled = definition ?? {};
              // For every caller, before a kept answer is looked up: measures
              // that anfra would answer wrong beside each other.
              if (definition !== undefined && switchesJoins(definition, aql)) {
                const joins = datasetJoins.read(dataset, share?.sync);
                await untilAborted(joins.done, deadline);
                const lists = queryLists(
                  definition,
                  joins,
                  aql,
                  narrowedBy(input, rules),
                );
                if (lists?.kind === "mixed")
                  throw measureCountsTwoWays(lists.measure, definition);
                if (lists?.kind === "apart")
                  throw measuresApart(lists.groups, definition, aql);
                if (lists?.kind === "unread") listsUnread = lists.measures;
              }
              // A definition naming a native that reads beyond its arguments
              // is refused before anfra runs it, not after: proved like a
              // caller's passthrough. So is every plan of a dataset whose
              // definitions could not be read: they allow nothing, and what
              // they name is then refused before it runs (final security
              // recheck, and review M2, 6 December 2026). A query that may
              // lose a total is proved first too, so none runs to be refused.
              if (
                verifyAll === undefined &&
                (checksTotals ||
                  definition === undefined ||
                  [...governedNatives].some(readsBeyondArguments))
              )
                verifyAll = verifyFunctions;
              const columns: StoredColumn[] = [];
              // Who may take an answer without a stored result is the
              // caller's to decide (page-read, the services that read their
              // answer once); a page export's answers are always stored.
              if (keepRows !== undefined) staged = countedPage();
              else if (
                inline &&
                !sort &&
                !prepareAnswer &&
                answerMaxBytes === QUERY_REST_MAX_BYTES &&
                principal.page_export === undefined
              ) {
                staged = stageInlinePage(
                  page_size ?? 100,
                  principal.kind === "anonymous"
                    ? ANONYMOUS_LIMITS.answerBytes
                    : RESULT_MAX_BYTES,
                );
              }
              const mcpHandoff =
                principal.kind !== "anonymous" &&
                principal.via === "mcp" &&
                prepareAnswer !== undefined &&
                answerMaxBytes === QUERY_MCP_MAX_BYTES;
              const handoff =
                mcpHandoff ||
                (publishInBackground &&
                  principal.kind !== "anonymous" &&
                  principal.page_export === undefined);
              // A browser that asked for a complete answer gets every row of
              // it, masked as the stored rows are, while those publish.
              if (
                inline &&
                handoff &&
                !sort &&
                principal.kind === "person" &&
                principal.via === "browser"
              )
                whole = wholeAnswer(deps.wholeAnswerBytes);
              const openWriter = async () => {
                if (writer === undefined && writerSlot === undefined)
                  writerSlot = await resultWriters?.acquire(deadline);
                const active = (writer ??= await results.create(principal, {
                  dataset,
                  aqlHash: requestedHash,
                  columns,
                  allowHandoff: handoff,
                  ...(!sort && { firstPageSize: page_size ?? 100 }),
                  rowScope,
                  // Read when the answer is finished, after every tag it
                  // touches is decided.
                  masking: () => masking?.stored() ?? null,
                }));
                if (staged) {
                  const kept = staged.take();
                  staged = undefined;
                  if (kept.totalRows) await active.append(kept.completePage);
                }
                return active;
              };
              // One row and change flags cover all batches without retaining the answer.
              let firstRow:
                QueryResult["result"]["records"][number] | undefined;
              const differs: boolean[] = [];
              const plan = warningPlan(aql, input);
              // Set once what proves the plan before anfra runs it is known.
              let executionVerified = false;
              const rowLimit = limit ?? ROW_CAP.default;
              const maxBytes =
                principal.kind === "anonymous"
                  ? ANONYMOUS_LIMITS.answerBytes
                  : RESULT_MAX_BYTES;
              const compiledRequest =
                inForce === undefined
                  ? undefined
                  : {
                      dataset,
                      aql,
                      input: sentInput,
                      semanticSourceDigest:
                        catalog.semanticSourceDigest ?? null,
                      runs: inForce.stamp,
                      utcDay: utcDayOf(now()),
                    };
              // An answer is kept and served only while one generation is
              // served: a publish or rollback changes the runs in force, so
              // its key, and a pending one keeps nothing. Without the served
              // AML's digest a definition change could not change the key,
              // so nothing is kept.
              const answerKey =
                compiledRequest !== undefined &&
                compiledRequest.semanticSourceDigest !== null &&
                servedGeneration(compiledRequest.runs)
                  ? queryAnswerKey({
                      ...compiledRequest,
                      limit: rowLimit,
                      maxBytes,
                    })
                  : null;
              // Compiled SQL is keyed by what this dataset's compile reads,
              // so a deploy that changes only other datasets keeps it; the
              // kept answer above stays keyed by the whole source.
              const sqlDigest = compileDigest(catalog, dataset) ?? null;
              const compileNow = () =>
                engine
                  .compile({ dataset, aql, input: sentInput, signal: deadline })
                  .catch(withhold);
              const compile = async () =>
                compiledHere(
                  await (anfraGate
                    ? anfraGate(compileNow, deadline)
                    : compileNow()),
                );
              // Answers a row rule shaped are kept in memory only, as their
              // compiled SQL is. So is a read whose rows its caller keeps, such
              // as search's list of names.
              const keptStore =
                rowScope === null &&
                keepRows === undefined &&
                answerKey !== null &&
                keptAnswers?.enabled === true
                  ? keptAnswers
                  : undefined;
              // A read of this answer for a reader of this shape that anfra is
              // running, such as the warm-up's after a start: wait for it,
              // then look up what it kept, through this reader's own proof
              // and masking below. A reader of another shape never waits.
              const flightKey =
                answerKey === null
                  ? null
                  : `${answerKey}:${accessVersion(principal)}`;
              const flight =
                flightKey === null ? undefined : flights.running(flightKey);
              if (flight !== undefined) await joinFlight(flight, deadline);
              let keptAnswer =
                answerKey === null
                  ? undefined
                  : (queryAnswers.header(answerKey) ??
                    (await keptStore?.header(answerKey)));

              // fixedDates: its SQL holds on every day, kept without the day.
              // dayDates: its SQL holds through this UTC day, which the kept
              // answer's key holds: a relative period of a day or coarser
              // replays without a compile; a window of hours never does. The
              // compile ahead (compile-ahead.ts) reads them the same way.
              const { anyDay: fixedDates, oneDay: dayDates } =
                compiledSqlHorizon(catalog, aql, sentInput);
              // SQL that holds through this UTC day only is keyed with it,
              // and is neither read nor kept close to midnight.
              const sqlDay = compiledSqlDay(
                { anyDay: fixedDates, oneDay: dayDates },
                now(),
              );
              let freshSql: KeptSql | undefined;
              if (
                keptAnswer !== undefined &&
                !dayDates &&
                hasCalendarBound(keptAnswer.sql)
              ) {
                freshSql = await compile();
                if (freshSql.sql !== keptAnswer.sql) {
                  if (answerKey !== null) {
                    queryAnswers.delete(answerKey);
                    keptStore?.delete(answerKey);
                  }
                  keptAnswer = undefined;
                }
              }
              // A governed query is proved before anfra runs it. Its SQL
              // comes from a kept answer or the cache when the same request
              // ran or compiled within the TTL; anfra then compiles it once,
              // to run it, unless the kept answer serves.
              let proved:
                | {
                    sql: string;
                    key: string | null;
                    kept: boolean;
                    /** As anfra may run it, unless it came from a kept answer. */
                    held?: KeptSql;
                  }
                | undefined;
              // Whether anfra streamed the SQL proved before it ran.
              const stream = { matched: false };
              const sqlKey =
                compiledRequest === undefined
                  ? null
                  : compiledSqlKey(
                      { ...compiledRequest, semanticSourceDigest: sqlDigest },
                      sqlDay,
                    );
              const heldSql = async () =>
                sqlKey === null
                  ? undefined
                  : compiledSql.get(sqlKey, rowScope === null);
              let held: KeptSql | undefined;
              if (
                verifyAll === undefined &&
                keptAnswer === undefined &&
                compiledSql.recheck !== undefined
              ) {
                // Nothing proves this dataset's plan before it runs. Held SQL
                // runs without a compile only after the function wall passed
                // on it, so the wall is this read's proof before the run.
                held = await heldSql();
                if (held?.run !== undefined) verifyAll = verifyFunctions;
              }
              // What proves the plan before anfra runs it.
              const proveFirst = verifyAll;
              executionVerified = !proveFirst;
              if (proveFirst) {
                const kept =
                  freshSql === undefined
                    ? keptAnswer === undefined
                      ? (held ?? (await heldSql()))
                      : { sql: keptAnswer.sql, at: undefined }
                    : undefined;
                // A kept answer's own SQL never runs as SQL: `held` is the
                // compiled SQL, or nothing.
                const chosen: KeptSql | { sql: string; at: undefined } =
                  freshSql ?? kept ?? (await compile());
                proved = {
                  sql: chosen.sql,
                  key: sqlKey,
                  kept: kept !== undefined,
                  ...(chosen.at !== undefined && { held: chosen }),
                };
                // On a hit as on a fresh compile: this request's own proof.
                await proveFirst(chosen.sql);
                // What each output may show is decided before anfra runs it
                // too, not only at the answer's header: a run that fails on a
                // stored value would answer for a field refused there.
                // A kept answer keeps what anfra said of its columns.
                const described: readonly QueryColumn[] | undefined =
                  keptAnswer?.queryColumns ??
                  (chosen as Partial<KeptSql>).run?.columns;
                if (described !== undefined)
                  await masking?.header(
                    described.map((column) => ({ ...column })),
                    keptAnswer?.fields ?? described.map(({ name }) => name),
                    { aql, input },
                  );
                // Then what no output shows: a step anfra computes and drops.
                await masking?.raising(
                  { aql, input: callerInput, fromGit },
                  described !== undefined,
                );
                if (described !== undefined || masking === null)
                  await verifyTotals(chosen.sql);
              }
              /** The SQL anfra says it runs. */
              let runs: string | undefined;
              let sieve: ReturnType<typeof rowSieve> | undefined;
              let keeps: ReturnType<NonNullable<typeof keepRows>> | undefined;
              const onHeader = async (
                header: QueryColumn[],
                fields: string[],
              ) => {
                await confirmRuns();
                await masking?.header(header, fields, { aql, input });
                // SQL not proved before it ran. A kept answer's was.
                if (runs !== undefined) await verifyTotals(runs);
                if (tally !== undefined) sieve = rowSieve(tally, fields);
                keeps = keepRows?.(fields, masking?.stored() ?? null);
              };
              let recorder: ReturnType<typeof answerRecorder> | undefined;
              const onBatch = async (
                received: (string | boolean | null)[][],
                signal: AbortSignal,
                // Rows the kept answer store masked for this mask set.
                masked = false,
              ) => {
                if (!executionVerified) throw notFound("not_found");
                // Kept as anfra sent it; every reader's rows are masked below.
                recorder?.add(received);
                // Too large to keep: whoever waits runs its own now.
                if (recorder?.over) flightLead?.end({ kept: false });
                // Masked here, before the batch is kept, stored or paged.
                const shown =
                  masking && !masked ? masking.mask(received) : received;
                const listed = sieve === undefined ? shown : sieve.keep(shown);
                const rows =
                  keeps === undefined ? listed : listed.filter(keeps);
                signal.throwIfAborted();
                lease.signal.throwIfAborted();
                whole?.add(rows);
                if (!staged?.append(rows)) {
                  const active = await openWriter();
                  if (signal.aborted || lease.signal.aborted) {
                    await active.abort();
                    signal.throwIfAborted();
                    lease.signal.throwIfAborted();
                  }
                  await active.append(rows);
                }
                signal.throwIfAborted();
                for (const row of rows) {
                  firstRow ??= row;
                  row.forEach((cell, index) => {
                    if (cell !== firstRow?.[index]) differs[index] = true;
                  });
                }
              };
              // A kept answer serves this reader only after the reader's own
              // proof passed on the kept SQL (above) and its own masking was
              // decided on the kept header. Its rows are found by the SQL it
              // proved and its mask set, so they are rows read for this SQL
              // under this mask set. They are masked for this reader on the
              // way out, as a run's are. Otherwise anfra runs the query.
              let replayed:
                Awaited<ReturnType<typeof engine.queryRows>> | undefined;
              if (keptAnswer !== undefined && compiledRequest !== undefined) {
                await onHeader(structuredClone(keptAnswer.queryColumns), [
                  ...keptAnswer.fields,
                ]);
                const rowsParts = {
                  sql: proved?.sql ?? keptAnswer.sql,
                  runs: compiledRequest.runs,
                  utcDay: compiledRequest.utcDay,
                  limit: rowLimit,
                  maxBytes,
                  mask: maskSetOf(masking?.stored() ?? null),
                };
                const inMemory = queryAnswers.rows(rowsParts);
                // The store holds only rows of a mask set that unmasks no
                // tag, already masked for it.
                const masked =
                  inMemory === undefined &&
                  (masking?.stored().unmasked.length ?? 0) === 0
                    ? await keptStore?.rows(rowsParts)
                    : undefined;
                const keptRows = inMemory ?? masked;
                if (keptRows !== undefined) {
                  executionVerified = true;
                  for (const rows of keptRows) {
                    deadline.throwIfAborted();
                    await onBatch(
                      rows.map((row) => [...row]),
                      deadline,
                      inMemory === undefined,
                    );
                  }
                  replayed = {
                    columns: structuredClone(keptAnswer.columns),
                    queryColumns: structuredClone(keptAnswer.queryColumns),
                    fields: [...keptAnswer.fields],
                    sql: keptAnswer.sql,
                    has_more: keptAnswer.has_more,
                    timings: structuredClone(keptAnswer.timings),
                  };
                }
              }
              if (replayed === undefined && answerKey !== null) {
                recorder = answerRecorder();
                // anfra runs it: this request leads its key, unless another
                // read does or the answer cannot be kept, as a window of
                // hours never is. Readers join it once anfra admits the run,
                // and stop waiting when its deadline ends it. A read ahead of
                // a click never leads: it stops when the pointer leaves.
                if (
                  flightKey !== null &&
                  principal.prefetch === undefined &&
                  !(proved !== undefined && hasIntradayBound(proved.sql))
                ) {
                  const lead = flights.lead(flightKey);
                  if (lead !== undefined) {
                    flightLead = lead;
                    const end = () => {
                      lead.end();
                    };
                    deadline.addEventListener("abort", end, { once: true });
                    unlistenFlight = () => {
                      deadline.removeEventListener("abort", end);
                    };
                  }
                }
              }
              // The SQL anfra runs is known: an unproved read becomes joinable
              // now, and a read bounded in hours keeps nothing, so whoever
              // waits for it runs its own.
              const planKnown =
                (check: (sql: string) => Promise<void>) =>
                async (sql: string) => {
                  if (hasIntradayBound(sql)) flightLead?.end({ kept: false });
                  else if (proved === undefined) flightLead?.start();
                  await check(sql);
                  runs = sql;
                };
              const rowsRequest: Parameters<typeof engine.queryRows>[1] = {
                dataset,
                aql,
                input: sentInput,
                limit: rowLimit,
                signal: deadline,
                ...(place !== undefined && { place }),
                verifyPlan: planKnown(
                  !proveFirst
                    ? verifyFunctions
                    : async (sql: string) => {
                        stream.matched = sql === proved?.sql;
                        // Kept SQL must be the SQL anfra runs. Otherwise the
                        // kept SQL is dropped, and the SQL anfra runs is
                        // proved here, before its first row is read, as a
                        // fresh compile anfra compiles differently is: this
                        // request's own proof, and nothing of it kept. A
                        // deploy or UTC midnight came between, or a dataset
                        // digest missed an input of its compile; the
                        // warning shows the last. A proof that refuses the
                        // SQL refuses the answer, as for any compile.
                        if (
                          !stream.matched &&
                          proved?.kept &&
                          sqlDay !== undefined &&
                          utcDayOf(now()) !== sqlDay
                        ) {
                          if (proved.key) compiledSql.delete(proved.key);
                          logger.info(
                            "anfra ran a new UTC day's SQL for kept SQL; proving it as a fresh compile",
                            { dataset, reason: "compiled_day_ended" },
                          );
                        } else if (!stream.matched && proved?.kept) {
                          if (proved.key)
                            compiledSql.delete(proved.key, proved.sql);
                          if (answerKey !== null) {
                            queryAnswers.delete(answerKey);
                            keptStore?.delete(answerKey);
                          }
                          logger.warn(
                            "anfra ran SQL other than the kept SQL proved for it; proving it as a fresh compile",
                            { dataset, reason: "compiled_plan_changed" },
                          );
                        }
                        await proveFirst(sql);
                        executionVerified = true;
                      },
                ),
                onHeader,
                maxBytes,
                // Its turn at anfra came: readers of its key may join
                // a read whose SQL was proved; an unproved one waits
                // for its SQL (planKnown).
                onAdmitted: () => {
                  if (proved !== undefined) flightLead?.start();
                },
              };
              /**
               * The SQL this request proved, when anfra may run it as it is
               * (AGENTS.md rule 4): anfra compiled it for exactly this
               * request, and it holds now. Undefined runs the AQL.
               */
              const runnable = async (): Promise<RunnableSql | undefined> => {
                if (proved === undefined || proved.key === null)
                  return undefined;
                const source = proved.held ?? (await heldSql());
                const run = source?.run;
                if (
                  run === undefined ||
                  run.sql !== proved.sql ||
                  !run.compiledFor({ dataset, aql, input: sentInput }) ||
                  // A reader with row rules: only what this process compiled.
                  ((rowScope !== null || rules.length > 0) &&
                    run.origin !== "compiled") ||
                  // Held SQL is compiled again after it ran, or not run.
                  (proved.kept && compiledSql.recheck === undefined) ||
                  aqlOnly.has(proved.key) ||
                  hasLimitDirective(aql) ||
                  hasIntradayBound(proved.sql) ||
                  !(
                    fixedDates ||
                    (dayDates
                      ? sqlDay !== undefined &&
                        compiledSqlDay(
                          { anyDay: false, oneDay: true },
                          now(),
                        ) === sqlDay
                      : !hasCalendarBound(proved.sql) ||
                        // Dates no horizon reads: this request's compile,
                        // on the day it was compiled.
                        (!proved.kept &&
                          compiledSqlDay(
                            { anyDay: false, oneDay: true },
                            now(),
                          ) === compiledRequest?.utcDay))
                  )
                )
                  return undefined;
                const names = await planOutputNames(proved.sql);
                if (
                  names === undefined ||
                  !sameNames(
                    names,
                    run.columns.map((column) => column.name),
                  )
                ) {
                  keepAsAql(proved.key);
                  return undefined;
                }
                return run;
              };
              // Whether anfra ran the proved SQL without compiling it.
              const ran = { compiled: false };
              const runRows = async () => {
                const run =
                  engine.runCompiled === undefined
                    ? undefined
                    : await runnable();
                if (run !== undefined && engine.runCompiled !== undefined)
                  try {
                    const answer = await engine.runCompiled(
                      principal,
                      {
                        ...rowsRequest,
                        run,
                        rowScoped: rowScope !== null || rules.length > 0,
                      },
                      onBatch,
                    );
                    ran.compiled = true;
                    return answer;
                  } catch (error) {
                    if (!(error instanceof CompiledColumnsChanged))
                      return withhold(error);
                    // Refused before its first row: the AQL runs instead, for
                    // this key from now on, and is proved again as it streams.
                    if (proved?.key) {
                      keepAsAql(proved.key);
                      compiledSql.delete(proved.key);
                    }
                    logger.warn(
                      "anfra answered compiled SQL under other columns; running its AQL",
                      { dataset, reason: "compiled_columns_changed" },
                    );
                    stream.matched = false;
                    executionVerified = false;
                  }
                return engine
                  .queryRows(principal, rowsRequest, onBatch)
                  .catch(withhold);
              };
              const streamed =
                replayed ??
                (await (anfraGate ? anfraGate(runRows, deadline) : runRows()));
              // anfra ran the SQL this request compiled and proved: keep it.
              // Only a fresh compile is kept, so an entry lives at most its
              // TTL from the compile, however often it is read.
              const noTimestampBounds = !hasIntradayBound(streamed.sql);
              const sharedCompile =
                rowScope === null &&
                compiledRequest !== undefined &&
                sqlDigest !== null
                  ? {
                      dataset,
                      aql,
                      input: sentInput,
                      semanticSourceDigest: sqlDigest,
                      utcDay: compiledRequest.utcDay,
                    }
                  : undefined;
              // Whether this run's answer was kept for the readers after it.
              let answerKept = false;
              // SQL compiled before this request ran, with no compile since.
              const heldRan = ran.compiled && proved?.kept === true;
              // What this answer is persisted under once its SQL was checked.
              let checkedParts: StoredRowsParts | undefined;
              // The SQL this request compiled was replaced, or anfra restarted,
              // while it ran: nothing would check its answer.
              const staleRan =
                ran.compiled &&
                proved?.key != null &&
                proved.held !== undefined &&
                !proved.kept &&
                compiledSql.stale?.(proved.key, proved.held) === true;
              if (
                noTimestampBounds &&
                (fixedDates ||
                  sqlDay !== undefined ||
                  !hasCalendarBound(streamed.sql)) &&
                executionVerified &&
                stream.matched &&
                proved?.key &&
                proved.held !== undefined &&
                !proved.kept
              )
                // Shared with every API process only when no row rule shaped
                // it: a row-scoped input holds the reader's own values.
                compiledSql.set(proved.key, proved.held, sharedCompile);
              deadline.throwIfAborted();
              if (rowScope === null)
                await deps.evidence?.record({
                  request_id: requestId,
                  sql: streamed.sql,
                });
              // In anfra 0.14.2 to 0.22.0, bare dataset metrics have
              // adhoc=true and isMeasure=false; from 0.24.0, adhoc=false and
              // isMeasure=true. The filter admits both. Direct aliases retain
              // their governed fieldName.
              metrics = [
                ...new Set(
                  streamed.queryColumns
                    .filter(
                      (column) =>
                        column.modelId === undefined &&
                        (!column.adhoc || !column.isMeasure) &&
                        governed.has(column.fieldName),
                    )
                    .map((column) => column.fieldName),
                ),
              ];
              deadline.throwIfAborted();
              const dateGrains = queryDateGrains(aql);
              for (const name of streamed.fields) {
                const typed = streamed.columns.find(
                  (column) => column.name === name,
                );
                const answered = streamed.queryColumns.find(
                  (column) => column.name === name,
                );
                if (!typed || !answered)
                  throw new Error("Query columns do not match its fields");
                // A client that knows the grain filters a picked bucket with
                // `matches`, which row rules refuse, so a pick that works
                // without it would fail. This request's own rules decide it,
                // on a copy: the kept answer below may serve another reader.
                const original = { ...answered };
                // A date by day is the date itself. Without a grain its pick
                // stays an `is` filter, which is exact there and which
                // masking (filtered-metrics.ts) and kept SQL read.
                const dateItself =
                  original.semantic_type === "date" &&
                  original.transform?.grain === "day";
                if (rules.length || dateItself) delete original.transform;
                const field = `${original.modelId ?? ""}.${original.fieldName}`;
                const override = input?.dateDrills.find(
                  (drill) => drill.field === field || drill.field === name,
                )?.grain;
                const grain =
                  override === "day" ||
                  override === "month" ||
                  override === "year"
                    ? override
                    : (dateGrains[name] ?? dateGrains[field] ?? "day");
                const maskedColumn = masking?.column(name, original);
                const clear = masking?.unmaskedTags(name) ?? [];
                columns.push({
                  ...(maskedColumn
                    ? {
                        ...typed,
                        type:
                          maskedColumn.query_column.semantic_type === "number"
                            ? "number"
                            : "string",
                        ...maskedColumn,
                      }
                    : {
                        ...typed,
                        query_column:
                          original.semantic_type === "date"
                            ? { ...original, date_grain: grain }
                            : original,
                      }),
                  ...(clear.length > 0 && { unmasked_tags: clear }),
                });
              }
              // anfra has read every row: confirm again before the answer
              // is kept, so a switch that began during the read refuses it.
              await confirmRuns();
              // Keep what anfra answered, unmasked, with the mask set of this
              // reader: only once the run's streamed SQL was proved, and for
              // a governed query, was the SQL proved before it ran.
              if (
                recorder !== undefined &&
                answerKey !== null &&
                !staleRan &&
                noTimestampBounds &&
                (verifyAll === undefined ||
                  (executionVerified && stream.matched)) &&
                (await planFunctionOffList(
                  streamed.sql,
                  undefined,
                  "replay",
                )) === undefined
              ) {
                const answer = recorder.kept({
                  sql: streamed.sql,
                  mask: maskSetOf(masking?.stored() ?? null),
                  columns: structuredClone(streamed.columns),
                  queryColumns: structuredClone(streamed.queryColumns),
                  fields: [...streamed.fields],
                  has_more: streamed.has_more,
                  timings: structuredClone(streamed.timings),
                });
                if (answer !== undefined && compiledRequest !== undefined) {
                  const parts = {
                    runs: compiledRequest.runs,
                    utcDay: compiledRequest.utcDay,
                    limit: rowLimit,
                    maxBytes,
                  };
                  answerKept = queryAnswers.keep(answerKey, answer, parts);
                  // Kept across a restart too, masked for this mask set,
                  // only when it shows no tagged value in the clear.
                  if (
                    keptStore !== undefined &&
                    (masking?.stored().unmasked.length ?? 0) === 0
                  ) {
                    const rowsParts = {
                      ...parts,
                      sql: answer.sql,
                      mask: answer.mask,
                    };
                    if (heldRan) checkedParts = rowsParts;
                    else
                      persistAnswer(
                        keptStore,
                        answerKey,
                        answer,
                        answer.batches,
                        rowsParts,
                        masking,
                      );
                  }
                }
              }
              // Held SQL ran with no compile of its own: compile it once more
              // behind readers, so a key that missed an input is caught.
              if (heldRan && proved !== undefined && proved.key !== null)
                compiledSql.recheck?.({
                  key: proved.key,
                  sql: proved.sql,
                  request: { dataset, aql, input: sentInput },
                  ...(sqlDay !== undefined && { day: sqlDay }),
                  ...(sharedCompile && { shared: sharedCompile }),
                  settled: settleAnswer({
                    answers: queryAnswers,
                    store: keptStore,
                    key: answerKey,
                    parts: checkedParts,
                    masking,
                  }),
                });
              // Whoever waits for this read looks it up now, or runs its own.
              flightLead?.end({ kept: answerKept });
              deadline.throwIfAborted();
              const stored =
                // Rows the caller took are never stored, cut short or not.
                staged && (!streamed.has_more || keepRows !== undefined)
                  ? staged.take()
                  : await (
                      await openWriter()
                    ).finish(
                      sha256(streamed.sql),
                      handoff
                        ? { pool, pageSize: page_size ?? 100, sort }
                        : undefined,
                    );
              staged = undefined;
              storedId = stored.id ?? undefined;
              storedRows = stored.totalRows;
              storedBytes = stored.bytes;
              let warningColumns = streamed.queryColumns;
              // anfra 0.14.2 marks shorthand metrics and model measures as adhoc dimensions.
              if (
                definition &&
                differs.some(Boolean) &&
                warningColumns.some(
                  (column) =>
                    column.adhoc &&
                    !column.isMeasure &&
                    !differs[streamed.fields.indexOf(column.name)],
                )
              ) {
                const metrics = new Set([
                  ...(definition.metrics ?? []).map((metric) => metric.name),
                  ...(definition.models ?? []).flatMap((model) =>
                    model.fields
                      .filter((field) => field.role === "measure")
                      .map((field) => `${model.name}->${field.name}`),
                  ),
                ]);
                warningColumns = warningColumns.map((column) => ({
                  ...column,
                  isMeasure: column.isMeasure || metrics.has(column.fieldName),
                }));
              }
              // Every stored row, when the read kept them all.
              let wholeRows =
                stored.id !== null && whole?.rows?.length === stored.totalRows
                  ? whole.rows
                  : undefined;
              const firstPage = (size = page_size ?? 100) => {
                if (wholeRows !== undefined) size = wholeRows.length;
                const held =
                  stored.id === null
                    ? stored.completePage
                    : (wholeRows ?? stored.firstPage);
                if (held === undefined) {
                  if (stored.id === null)
                    throw new Error("Missing inline rows");
                  return page(principal, stored.id, { page_size: size, sort });
                }
                const rows = held.length <= size ? held : held.slice(0, size);
                return formatPage(
                  principal,
                  stored.id,
                  stored.totalRows,
                  stored.id !== null && rows.length < stored.totalRows
                    ? resultCursor(
                        stored.id,
                        sort ?? "",
                        stored.ordinals?.[rows.length - 1] ?? rows.length - 1,
                      )
                    : null,
                  columns,
                  columns.map((column) => column.name),
                  rows,
                );
              };
              let first = await firstPage();
              const warnings = repeatedTotals({
                columns: warningColumns,
                result: {
                  fields: streamed.fields,
                  records:
                    firstRow === undefined
                      ? []
                      : [
                          firstRow,
                          firstRow.map((cell, index) =>
                            differs[index]
                              ? cell === null
                                ? false
                                : null
                              : cell,
                          ),
                        ],
                },
              });
              if (storedRows > 0 || plan.unchecked)
                warnings.push(
                  ...(await unappliedFields(
                    dataset,
                    definition,
                    plan,
                    streamed.queryColumns,
                    (name) => {
                      const index = streamed.fields.indexOf(name);
                      return !differs[index] && firstRow?.[index] != null;
                    },
                    share?.sync,
                  )),
                );
              if (listsUnread !== undefined)
                warnings.push({
                  code: "warnings_not_checked",
                  suggestion: `Whether ${listsUnread.length > 0 ? clipped(listsUnread.join(", ")) : "the measures of this query"} may stand beside the others could not be checked. Measures that count the same thing by different joins, or whose total the breakdown does not split, can answer wrong in one query: ask for each in a query of its own to be sure.`,
                });
              const build = () => ({
                ...first,
                ...(stored.id !== null &&
                  stored.pending && { csv_status: "pending" as const }),
                aql,
                request_id: requestId,
                sql_hash: sha256(streamed.sql),
                has_more: streamed.has_more,
                timings: streamed.timings,
                link:
                  input === undefined
                    ? queryLink(ui, publicBaseUrl, dataset, aql)
                    : null,
                link_target: {
                  kind: "dataset" as const,
                  key: { name: dataset },
                },
                warnings,
              });
              let answer = build();
              const pageBytes = () => {
                const wire = JSON.stringify(answer);
                return (
                  Buffer.byteLength(wire) +
                  Buffer.byteLength(JSON.stringify(wire)) +
                  answerEnvelopeBytes +
                  1024
                );
              };
              while (
                stored.id !== null &&
                answerMaxBytes === QUERY_MCP_MAX_BYTES &&
                pageBytes() > answerMaxBytes &&
                first.result.records.length > 1
              ) {
                first = await firstPage(
                  Math.max(1, Math.floor(first.result.records.length / 2)),
                );
                answer = build();
              }
              if (
                answerMaxBytes === QUERY_MCP_MAX_BYTES &&
                pageBytes() > answerMaxBytes
              )
                throw new AnswerTooLarge(pageBytes(), answerMaxBytes);
              const sqlHash = answer.sql_hash;
              const register = (sent: typeof answer) => {
                const rows = sent.result.records.length;
                answers.set(sent, {
                  sizing: new WeakRef(sent),
                  mcp: answerMaxBytes === QUERY_MCP_MAX_BYTES,
                  principal: `${principal.kind}:${principal.id}`,
                  dropped: (code) =>
                    audit.record({
                      principal,
                      requestId,
                      action: "query",
                      resource: { kind: "dataset", id: dataset },
                      dataset,
                      aqlHash: requestedHash,
                      ...(rowScope === null && { sqlHash }),
                      rows,
                      decision: "allow",
                      status: code,
                    }),
                });
              };
              register(answer);
              if (prepareAnswer) {
                requireStoredAnswer(answer);
                release = await prepareAnswer(answer, lease.signal);
              } else {
                try {
                  release = bufferQueryAnswer(
                    answer,
                    Buffer.byteLength(JSON.stringify(answer)),
                    lease.signal,
                  );
                } catch (error) {
                  // A whole answer the held budget cannot take now is paged.
                  if (
                    !(error instanceof AnswerBudgetFull) ||
                    wholeRows === undefined
                  )
                    throw error;
                  wholeRows = undefined;
                  whole?.release();
                  first = await firstPage();
                  answer = build();
                  register(answer);
                  release = bufferQueryAnswer(
                    answer,
                    Buffer.byteLength(JSON.stringify(answer)),
                    lease.signal,
                  );
                }
              }
              whole?.release();
              if (
                tally !== undefined &&
                answer.masked_fields?.some(
                  ({ field }) => field === tally.value,
                ) !== true
              ) {
                const read =
                  answer.result_id === null
                    ? undefined
                    : await results.tally?.(answer.result_id, principal, tally);
                if (read === undefined || sieve === undefined)
                  throw new Error("The rows of a number were not stored");
                tally.read(read, sieve.left());
              }
              return answer;
            },
            (result) => ({
              ...(rowScope === null && { sqlHash: result.sql_hash }),
              ...(result.csv_status === "pending" && {
                reason: "result_pending",
              }),
              rows: storedRows,
              bytes: storedBytes,
              metrics,
            }),
            responseSignal,
            {
              log: rowLog,
              ...(okWritten !== undefined &&
                prepaid !== undefined && {
                  handOff: (written: Promise<void>) => {
                    const committed = written.catch((error: unknown) => {
                      // Not on record, so never answered: the read fails
                      // now. Nothing links to the stored result, which goes
                      // as on any failure, once a background publication of
                      // it has settled.
                      const unlinked = storedId;
                      if (unlinked)
                        void (async () => {
                          await writer?.settled().catch(() => undefined);
                          await pool.query(
                            "delete from query_result where id = $1 and principal_kind = $2 and principal_id = $3",
                            [unlinked, principal.kind, principal.id],
                          );
                        })().catch((failure: unknown) => {
                          pool.emit("error", failure);
                        });
                      throw error;
                    });
                    // Handled here too: a query that throws after handing it
                    // on leaves no one to wait on it, and an unhandled
                    // rejection would end the process.
                    void committed.catch(() => undefined);
                    okWritten(committed);
                  },
                }),
            },
          );
          if (!responseSignal || responseSignal.aborted) close();
          onMasking?.(masking?.stored() ?? null, (output) =>
            masking?.behind(output),
          );
          return answer;
        } catch (caught) {
          close();
          release?.();
          // A decision row whose write failed answers the request, whatever
          // else stopped it before anfra: an audit failure is never hidden.
          const unwritten = await timed("audit", () => log.written()).then(
            () => undefined,
            (failure: unknown) => failure,
          );
          const error =
            unwritten instanceof AuditUnavailable ? unwritten : caught;
          await writer?.abort();
          if (storedId)
            await pool.query(
              "delete from query_result where id = $1 and principal_kind = $2 and principal_id = $3",
              [storedId, principal.kind, principal.id],
            );
          if (responseSignal?.aborted && error instanceof AuditUnavailable)
            throw error.cause;
          throw error;
        } finally {
          unlistenFlight?.();
          flightLead?.end();
          staged?.take();
          whole?.release();
          leave();
          const free = writerSlot;
          if (free !== undefined) {
            if (writer === undefined) free();
            else void writer.settled().then(free);
          }
        }
      }),
  };
  return {
    ...implementation,
    async queryDataset(principal, input, options) {
      const answer = await implementation.queryDataset(
        principal,
        input,
        options,
      );
      requireStoredAnswer(answer);
      return answer;
    },
    queryPageDataset: (principal, input, options) =>
      implementation.queryDataset(principal, input, options, true),
    readAuditFailure: (prepaid) => readLogs.get(prepaid)?.failure(),
  };
}

// No left boundary: JSON escapes such as \n put a letter before a name in
// the stringified input, and a lexer may split 1mb_source_x. Refusing a name
// that only contains the prefix is the safe side.
const RESERVED_SOURCE = new RegExp(`${SOURCE_CHECK_PREFIX}\\w*`, "gi");

/**
 * The first `mb_source_` name a query's AQL or input holds other than the
 * alert service's own exact source check, with the part it was found in.
 */
function reservedSourceName(
  aql: string,
  input: QueryTransforms | undefined,
  sourceCheck: string | undefined,
): { field: string; value: string } | undefined {
  for (const [field, text] of [
    ["aql", aql],
    ["input", input === undefined ? "" : JSON.stringify(input)],
  ] as const)
    for (const [name] of text.matchAll(RESERVED_SOURCE))
      if (name !== sourceCheck) return { field, value: name };
  return undefined;
}

/**
 * Where the catalog page for this query lives, or null past MAX_LINK
 * characters. Our screen carries the query; a project's own template for the
 * dataset is the dataset's address alone.
 */
export function queryLink(
  ui: Ui,
  base: URL,
  dataset: string,
  aql: string,
): string | null {
  const screen = linkTo(ui, "dataset", { name: dataset });
  const link =
    screen?.startsWith("/") === true
      ? `${base.origin}${screen}?aql=${encodeURIComponent(aql)}`
      : screen;
  return link === null || link.length > MAX_LINK ? null : link;
}

/**
 * A breakdown by a dimension with no path to the fact repeats the fact's total
 * in every row, and nothing errors. It looks like this: two rows or more, a
 * dimension that varies, a measure that does not.
 */
function repeatedTotals(
  result: Pick<QueryResult, "columns" | "result">,
): QueryWarning[] {
  const { fields, records } = result.result;
  if (records.length < 2) return [];
  const distinct = (column: QueryColumn) => {
    const index = fields.indexOf(column.name);
    return new Set(records.map((row) => JSON.stringify(row[index])));
  };
  const varies = result.columns.some(
    (column) => !column.isMeasure && distinct(column).size >= 2,
  );
  if (!varies) return [];
  const warnings: QueryWarning[] = [];
  for (const column of result.columns) {
    if (!column.isMeasure || distinct(column).size !== 1) continue;
    const repeated = records[0]?.[fields.indexOf(column.name)];
    // A measure that is null everywhere has no total to repeat.
    if (
      typeof repeated !== "string" &&
      typeof repeated !== "number" &&
      typeof repeated !== "boolean"
    )
      continue;
    // anfra 0.24.0 names a model measure's model apart: name it as AQL does.
    const field =
      column.modelId === undefined
        ? column.fieldName
        : `${column.modelId}.${column.fieldName}`;
    warnings.push({
      code: "repeated_total",
      message: `${field} is ${String(repeated)} in every row, though the rows differ by a dimension. It is probably the fact's total, repeated.`,
      field,
      value: repeated,
      rule: "A breakdown by a dimension with no path to the fact repeats the fact's total in every row.",
      suggestion:
        "Break down by a dimension related to the fact, or drop the dimension to get the one total.",
    });
  }
  return warnings;
}

/** A request whose audit row could not be written is not answered. */
async function guardAudit<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AuditUnavailable) throw unavailable(error);
    throw error;
  }
}

/**
 * A passthrough under row rules. The warehouse may evaluate the native call
 * on a row the rules exclude before the rule's own filter or join drops it,
 * so its result or its error would answer for a row the caller may not read.
 */
const rowScopedPassthrough = (call: PassthroughCall) =>
  new ServiceError(
    403,
    "row_scoped_passthrough",
    `${call.field} calls ${call.name}, one of anfra's SQL passthrough functions, while row rules limit the rows of this dataset you may read.`,
    undefined,
    {
      field: call.field,
      value: call.name,
      rule: "While a row rule applies to you on a dataset, caller AQL and query input may not call sql_*, agg_* or ai_* functions in a filter, dimension, measure or anywhere else: the warehouse may run native SQL on rows outside your rules before they are excluded.",
      suggestion:
        "Use AQL's typed functions and operators instead; a definition in git may still call a passthrough, reviewed.",
    },
  );

/** The natives a dataset's definitions name through a passthrough, cached. */
const definitionNatives = new WeakMap<ShowDataset, ReadonlySet<string>>();
function datasetPassthroughNatives(
  definition: ShowDataset | undefined,
): ReadonlySet<string> {
  if (definition === undefined) return new Set();
  let natives = definitionNatives.get(definition);
  if (natives === undefined) {
    natives = governedPassthroughNatives(
      [
        ...(definition.metrics ?? []),
        ...(definition.models ?? []).flatMap((model) => model.fields),
      ].flatMap((field) =>
        field.definition === undefined ? [] : [field.definition],
      ),
    );
    definitionNatives.set(definition, natives);
  }
  return natives;
}

/**
 * Caller AQL under row rules that could raise an error on a stored value: the
 * warehouse may evaluate it on a row the rules exclude before they exclude
 * it, so its error, or a bare failure, would answer for that row.
 */
const rowScopedRaising = (found: RowScopedExpression) =>
  new ServiceError(
    403,
    "row_scoped_expression",
    `${found.field} uses ${found.construct}, which can fail on a stored value, while row rules limit the rows of this dataset you may read.`,
    undefined,
    {
      field: found.field,
      value: found.construct,
      rule: "While a row rule applies to you on a dataset, caller AQL and the code of query input may hold only field and metric references, literals, comparisons, and, or, not, in, is, between, like and ilike with a string literal pattern holding no backslash, the pipe, and the functions count, count_distinct, sum, avg, min, max, the date grains, where, of_all, relative_period, interval (up to 1000 years in all), with_relationships, dimensionalize, exclude_grains, case and coalesce. A structured filter may use a comparison or a pattern operator whose values hold no backslash. A number has at most six decimal places and 19 digits, and a quoted text ends on its own line. Arithmetic, casts, comments, matches and regular expressions, other operator words and other functions are refused: the warehouse may evaluate them on rows outside your rules, and an error would answer for those rows.",
      suggestion:
        "Use a governed metric or dimension that computes the value, or filter with plain comparisons on fields; a computation belongs in a definition in git.",
    },
  );

const LISTS_RULE =
  "Two measures of one query do not count the same thing, such as days or shops, by different joins under a filter, a breakdown or a limit on the rows you may read: the query engine works out once which of them are left, by the first measure's joins, and would answer the second from that.";

const TOTALS_RULE =
  "A measure that a breakdown does not split, such as ad spend by order, repeats its total in every row. Beside measures that other rows have, the query engine leaves that total out of some rows, and works out anything built on it without it.";

const clipped = (text: string) =>
  text.length > 2_000 ? `${text.slice(0, 2_000)}...` : text;

/**
 * What a page's reader calls a measure: its metric's label, or how it is written,
 * or the name the query gives it where that is long.
 */
const calledBy =
  ({ metrics = [] }: Pick<ShowDataset, "metrics">) =>
  (measure: string) => {
    const given = /^(\w+)\s*:(?!:)\s*/.exec(measure);
    const written = measure.slice(given?.[0].length ?? 0);
    const name = /^[a-zA-Z_]\w*(?=\s*(?:\||$))/.exec(written)?.[0];
    const metric = metrics.find((each) => each.name === name);
    // A hidden metric keeps the name the caller wrote.
    return metric
      ? metric.hidden
        ? metric.name
        : (metric.label ?? metric.name)
      : written.length > 80
        ? (given?.[1] ?? `${written.slice(0, 80)}...`)
        : written;
  };

/**
 * Measures that answer right only in queries of their own (shared-lists.ts). A
 * page shows the message to its reader; the rest is for who writes the query.
 */
export const measuresApart = (
  groups: readonly (readonly string[])[],
  definition: Pick<ShowDataset, "metrics">,
  /** The query itself, for a page that asks its measures apart. */
  aql = "",
  rule = LISTS_RULE,
  /** Of the last groups, which only repeat totals: what splits each (lost-totals.ts). */
  repeats: LostTotals["repeats"] = [],
) => {
  const named = groups.map((group) => [
    ...new Set(group.map(calledBy(definition))),
  ]);
  const all = [...new Set(named.flat())];
  const who =
    all.length === 1
      ? `Two numbers called ${all.join("")} cannot be shown together yet`
      : all.length === 2 && named.flat().length === 2
        ? `${all.join(" and ")} cannot be shown together yet`
        : `Not all of these numbers can be shown together yet: ${all.slice(0, 6).join(", ")}${all.length > 6 ? " and others" : ""}`;
  return new MeasuresApart(
    `${who}. Each number is right when it is asked for on its own.`,
    {
      field: "aql",
      value: clipped(groups.map((group) => group.join(", ")).join(" | ")),
      rule,
      suggestion: `Send ${String(groups.length)} queries with the same filters and breakdowns, each sorted only by what it asks for, and join their rows yourself. Their measures: ${clipped(groups.map((group, at) => `(${String(at + 1)}) ${group.join(", ")}`).join("; "))}.${repeats.length > 0 ? ` Take the rows from the first ${String(groups.length - repeats.length)}: the rest repeats a total, so fill it in. One that a breakdown splits, such as spend by day, also gets a row for each day no row has.` : ""}`,
    },
    apartQueries(aql, groups, repeats),
  );
};

/** A measure no query answers right here (shared-lists.ts). */
const measureCountsTwoWays = (
  measure: string,
  definition: Pick<ShowDataset, "metrics">,
) =>
  new ServiceError(
    400,
    "measure_counts_two_ways",
    `${calledBy(definition)(measure)} cannot be shown correctly here yet.`,
    undefined,
    {
      field: "aql",
      value: clipped(measure),
      rule: LISTS_RULE,
      suggestion:
        "Ask for the metrics it is built from, each in a query of its own, and combine them yourself. Where a filter or breakdown of the query causes it, leaving that out helps too.",
    },
  );

/** A filter's value that anfra would read as part of the query (codeInValue). */
const valueNotData = ({ field, value }: { field: string; value: string }) =>
  new ServiceError(
    400,
    "invalid_query",
    `${field} holds text the query engine would read as part of the query.`,
    undefined,
    {
      field,
      value: value.replace(/[\u2028\u2029]/gu, " ").slice(0, 64),
      rule: "A filter's value holds no `(`, quote or `//` after a `)` unless its field is declared as text, and no line or paragraph separator (U+2028, U+2029).",
      suggestion:
        "Give a plain date, period or number, such as 2026-08-01 or last 7 days, and put each further condition in a filter of its own.",
    },
  );

/**
 * A passthrough to a native function off BOUND_PLAN_FUNCTIONS, for every
 * caller: `sql_text('query_to_xml', ...)` runs SQL on any relation the
 * warehouse reader can read, past the per-dataset access decision.
 */
const passthroughNotAllowed = (call: OffListCall) =>
  new ServiceError(
    403,
    "passthrough_not_allowed",
    call.piped
      ? `${call.field} pipes a value into ${call.name}, which makes it the native function's name.`
      : call.native === null
        ? `${call.field} calls ${call.name} without a plain native function name as its first argument.`
        : `${call.field} calls ${call.name} with the native function ${call.native}, which may read more than its arguments.`,
    undefined,
    {
      field: call.field,
      value: call.native ?? call.name,
      rule: "A sql_* or agg_* passthrough may name, as a plain single-quoted first argument and never through a pipe, only a native function that reads nothing but its arguments (BOUND_PLAN_FUNCTIONS in apps/api/src/semantic/masked-plan.ts). Functions that take SQL text, a relation, a file or a setting, catalog and set-returning functions, and every ai_* function are refused.",
      suggestion:
        "Use AQL's typed functions, or a passthrough to a function on the list, such as sql_text('lower', field) or sql_date('date_trunc', 'month', field).",
    },
  );

/** Compiled SQL over what query_execution records (PLAN_MAX_BYTES). */
const sqlTooLarge = () =>
  new ServiceError(
    400,
    "query_sql_too_large",
    "The query compiles to more SQL than can be recorded. Simplify the AQL.",
    undefined,
    {
      field: "aql",
      rule: "Compiled SQL is at most 256 KiB (262,144 bytes).",
      suggestion: "Select fewer measures or simplify the AQL.",
    },
  );

/** A compiled plan calls what may read more than its arguments. */
const planFunctionRefused = (name: string) => {
  // `pg_catalog.read_csv` or `read_csv in FROM`: the function's own name.
  const fn = (name.split(" ")[0] ?? "").split(".").at(-1) ?? "";
  const reads = readsBeyondArguments(fn);
  return new ServiceError(
    403,
    "passthrough_not_allowed",
    reads
      ? `The compiled plan uses ${name.slice(0, 64)}, which reads beyond its arguments: no passthrough may call it, a definition's included.`
      : `The compiled plan uses ${name.slice(0, 64)}, which may read more than its arguments.`,
    undefined,
    {
      field: "aql",
      value: name.slice(0, 64),
      rule: "Every compiled plan is exactly one SELECT and may call only functions that read nothing but their arguments (BOUND_PLAN_FUNCTIONS in apps/api/src/semantic/masked-plan.ts) or that the dataset's own definitions name through a passthrough, with no function in FROM, XML or JSON table construct, session value or catalog cast. A function that reads files, relations, SQL text, settings, the catalog or a sequence (READS_BEYOND_ARGUMENTS) is refused even when a definition names it.",
      suggestion: reads
        ? "Read what the function reads in a dbt model instead of a passthrough, and point the definition at the model's column."
        : "Use AQL's typed functions; a maintainer adds a native function to the list only after checking it reads nothing but its arguments.",
    },
  );
};

/** Fields no relationship joins: retrying, or asking anfra at all, cannot add a join. */
const unrelatedDimensions = (detail?: EngineDetail) =>
  new ServiceError(
    400,
    "unrelated_dimensions",
    "The selected fields have no relationship in this dataset.",
    undefined,
    {
      field: "aql",
      rule: "Selected dimension fields must have a relationship in the dataset.",
      suggestion: "Query the unrelated facts separately.",
      ...(detail !== undefined && { detail }),
    },
  );

/** The input anfra named in its refusal, else the AQL. */
function refusedField(detail: EngineDetail | undefined): string {
  const named = detail?.violations?.find(({ field }) => field !== null)?.field;
  return named ?? "aql";
}

function engineFailure(error: unknown, principal?: Principal): ServiceError {
  const busy = () =>
    demoRefusal("demo_busy", 0, "The engine is busy or timed out.", 2, 503);
  if (error instanceof ServiceError) return error;
  if (error instanceof QueryEvidenceUnavailable) {
    if (error.code === "query_evidence_too_large") return sqlTooLarge();
    // The cause is logged by its name, code and frames, never its message.
    return unavailable(error);
  }
  if (error instanceof AnswerBudgetFull)
    return new ServiceError(
      error.bytes * 2 > ANSWER_SHARE ? 400 : 503,
      error.bytes * 2 > ANSWER_SHARE
        ? "answer_over_share"
        : "answer_budget_full",
      "This answer does not fit the held-answer budget.",
      error.bytes * 2 > ANSWER_SHARE ? undefined : QUERY_BUDGET_RETRY_SECONDS,
      {
        field: "answer_bytes",
        value: error.bytes,
        rule: `This answer charges ${String(error.bytes * 2)} bytes. One principal may hold at most ${String(ANSWER_SHARE)} charged bytes; the main budget is ${String(QUERY_ANSWER_BYTES_HELD)} bytes with a separate 2 MiB small pool capped at 256 KiB per principal.`,
        suggestion:
          error.bytes * 2 > ANSWER_SHARE
            ? `${error.batch ? "Split the batch, or " : ""}lower ${error.page ? "page_size" : "limit"} to ${String(error.limit)}.`
            : `Retry after ${String(QUERY_BUDGET_RETRY_SECONDS)} s, or lower ${error.page ? "page_size" : "limit"}.`,
        cause: error,
      },
    );
  if (error instanceof AnswerTooLarge && principal?.kind === "anonymous")
    return demoResultTooLarge(error.bytes);
  if (error instanceof AnswerTooLarge)
    return new ServiceError(400, "answer_too_large", error.message, undefined, {
      field: "answer_bytes",
      value: `at least ${String(error.bytes)} bytes`,
      rule:
        error.cap === RESULT_MAX_BYTES
          ? "Stored results are at most 256 MiB (268,435,456 bytes)."
          : error.cap === QUERY_MCP_MAX_BYTES
            ? "MCP pages are at most 2 MiB (2,097,152 bytes) serialized."
            : "REST answers are at most 8 MiB (8,388,608 bytes) before parsing.",
      suggestion:
        error.cap === QUERY_MCP_MAX_BYTES
          ? "Download the earlier csv_url into your workspace for rows that cannot fit in an MCP page, or rerun with fewer columns or aggregates."
          : "Lower limit, select fewer columns or aggregate.",
    });
  if (
    principal?.kind === "anonymous" &&
    (error instanceof AnfraQueueTimeout ||
      (error instanceof AnfraError &&
        ([408, 429, 503].includes(error.status) ||
          error.reason === "out_of_memory")) ||
      (error instanceof DOMException &&
        ["TimeoutError", "AbortError"].includes(error.name)) ||
      (error instanceof Error &&
        error.cause instanceof DOMException &&
        ["TimeoutError", "AbortError"].includes(error.cause.name)))
  )
    return busy();
  if (error instanceof AnfraQueueTimeout)
    return new ServiceError(
      503,
      "unavailable",
      "The query engine is busy. Retry in a few seconds.",
      undefined,
      { suggestion: "Retry in a few seconds." },
    );
  if (error instanceof SemanticRefusal && error.reason === "limit")
    return new ServiceError(
      400,
      "invalid_limit",
      error.message,
      undefined,
      error.detail,
    );
  // anfra's own message, code and diagnostics go to the caller in detail,
  // redacted of infrastructure and withheld values (semantic/engine-errors.ts).
  const detail = error instanceof AnfraError ? error.detail() : undefined;
  if (error instanceof AnfraError && error.reason === "relationship_not_found")
    return unrelatedDimensions(detail);
  // Nothing is broken, the engine is full. It usually was tried twice (semantic/engine.ts).
  if (error instanceof AnfraError && error.reason === "out_of_memory")
    return new ServiceError(
      503,
      "engine_out_of_memory",
      "The query engine is too busy right now. Try again in a moment.",
      undefined,
      {
        rule: "A query runs within its share of the query engine's memory.",
        suggestion:
          "Retry in a few seconds. If it fails again, narrow the period or select fewer columns.",
        cause: error,
        ...(detail !== undefined && { detail }),
      },
    );
  // anfra compiled the AQL, but its data source could not run the SQL: a mart
  // not built yet, a dropped table or a full disk (SQLSTATE 53100).
  if (
    error instanceof AnfraError &&
    error.status === 422 &&
    error.code === "query_failed"
  )
    return new ServiceError(
      400,
      "engine_query_failed",
      "The data source failed to run the query; the AQL itself was accepted.",
      undefined,
      {
        field: "dataset",
        rule: "A query runs only against marts the warehouse has built and can read.",
        suggestion:
          "Check the warehouse and the dataset's models with mb ops doctor --json and mb ops run --json, then retry.",
        cause: error,
        ...(detail !== undefined && { detail }),
      },
    );
  if (
    error instanceof AnfraError &&
    ((error.status >= 400 && error.status < 500) ||
      error.reason === "compile_refused")
  )
    return new ServiceError(
      400,
      "invalid_query",
      `The query engine refused the query (${error.code ?? "no code"}). ${detail === undefined ? "Check the AQL against the dataset's fields and try again." : "Its message is in detail."}`,
      undefined,
      {
        field: refusedField(detail),
        rule: "A query compiles against the dataset's models, metrics and relationships.",
        suggestion:
          "Fix the AQL where detail.diagnostics points, or check the dataset's fields with the catalog, and try again.",
        cause: error,
        ...(detail !== undefined && { detail }),
      },
    );
  return new ServiceError(
    502,
    "engine_unavailable",
    "The query engine did not answer. Retry in a few seconds.",
    undefined,
    {
      suggestion: "Retry in a few seconds.",
      cause: error,
      ...(detail !== undefined && { detail }),
    },
  );
}
