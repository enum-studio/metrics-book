// What anfra 0.30.0's core API answers, written from the answers the probe
// recorded (docs/decisions/anfra/answers/). Field names are anfra's own, on the
// wire, so keep them as they are. A field marked "OpenAPI only" is in no
// recorded answer: its only source is anfra's api/openapi.yaml at v0.30.0.
// A field is optional where the OpenAPI says so, though every answer had it.
//
// anfra 0.23.0 added three fields the api leaves out on purpose, so the
// parsers drop them: a query column's `expression` (the caller's own AQL,
// echoed back) and `models` (anfra's description of what a measure reads,
// which masking must not trust over the compiled plan), and a dataset's
// `relationships`, which no reader uses (docs/decisions/anfra/upgrade_0_24.md).
// anfra 0.25.0 adds a dataset's and a model's `location` and `@tags` in
// core.show, dropped the same way (docs/decisions/anfra/upgrade_0_25.md).
// anfra 0.26.0 makes `sql` optional for a host that strips it. anfra strips
// nothing itself, so the parsers still require `sql`
// (docs/decisions/anfra/upgrade_0_26.md).
// anfra 0.28.0 turns each of status's sidecars into an object with its
// `health`, and adds anfra-node's worker `pool`, which the parser drops. A
// core.show answer may carry `digests` when asked for them; the api never asks
// (docs/decisions/anfra/upgrade_0_28.md).
// anfra 0.29.0 adds `observability` to status, where anfra's own traces go. The
// parser drops it (docs/decisions/anfra/upgrade_0_30.md).

/** A file that does not compile, from core.validate.broken.json. */
export type CompileError = {
  message: string;
  filePath?: string;
  row?: number;
  col?: number;
};

/** A dimension, measure, param or metric of a model or dataset. */
export type ShowField = {
  fqn: string;
  name: string;
  label?: string;
  description?: string;
  role: "dimension" | "measure" | "param" | "metric";
  type: string;
  hidden: boolean;
  aggregation?: string; // OpenAPI only
  definition?: string;
  definedInDataset?: boolean; // OpenAPI only
  format?: unknown; // OpenAPI only
};

export type ShowModel = {
  fqn: string;
  name: string;
  label?: string;
  description?: string;
  fields: ShowField[];
};

export type ShowDataset = {
  kind: "dataset";
  fqn: string;
  name: string;
  label?: string;
  description?: string; // OpenAPI only
  models?: ShowModel[];
  metrics?: ShowField[];
};

/** core.show: the dataset named by fqn, or the repo's datasets without one. */
export type ShowResult = {
  // The repo kind is OpenAPI only.
  object: ShowDataset | { kind: "repo"; datasets: ShowDataset[] };
  diagnostics: CompileError[];
};

// A value in a row: every number a string with every digit (recorded), null
// as null. The boolean, list and map members, and NaN and the infinities as
// "NaN", "Infinity" and "-Infinity", are OpenAPI only.
export type QueryValue =
  string | boolean | null | QueryValue[] | { [key: string]: QueryValue };

/** The grains a column's `transform` may name: those a date drill takes. */
export const TRANSFORM_GRAINS = [
  "year",
  "quarter",
  "month",
  "week",
  "day",
  "hour",
  "minute",
] as const;

/** The function of its field a dimension shows, as `field | month()` writes it. */
export type ColumnTransform = {
  kind: "date_trunc";
  grain: (typeof TRANSFORM_GRAINS)[number];
};

export type QueryColumn = {
  /** API-owned display context, persisted with stored query results. */
  date_grain?: "day" | "month" | "year";
  name: string;
  fieldName: string;
  label: string;
  adhoc: boolean;
  isMeasure: boolean;
  modelId?: string;
  aggregation?: string; // OpenAPI only
  semantic_type?:
    | "bit"
    | "date"
    | "datetime"
    | "json"
    | "number"
    | "text"
    | "truefalse"
    | "unknown";
  /**
   * Absent when the column shows the field itself, and when anfra names a kind
   * or grain this api does not know. The query service also leaves it out of a
   * date by day, a masked column and an answer row rules limited.
   */
  transform?: ColumnTransform;
  /** Arrow's type. Every key after label is answered but not in the OpenAPI. */
  arrow_type?: {
    type: string;
    label: string;
    unit?: string;
    timezone?: string;
    /** A decimal's digits, or a float's width by name: "DOUBLE". */
    precision?: number | string;
    scale?: number;
    bit_width?: number;
  };
  db_type?: string;
};

export type QueryResult = {
  /** The AQL that ran; absent for SQL. */
  aql?: string;
  sql: string;
  columns: QueryColumn[];
  result: { fields: string[]; records: QueryValue[][] };
  has_more: boolean;
  timings: QueryTimings;
};

export type QueryTimings = {
  steps: { step: string; start_ms: number }[];
  end_ms: number;
};

export type DiagramLink = {
  type: string;
  to: string;
  props?: Record<string, unknown>; // OpenAPI only
};

export type DiagramNode = {
  id: string;
  type: string;
  label: string;
  ref?: string; // OpenAPI only
  tags?: string[]; // OpenAPI only
  props?: Record<string, unknown>;
  links?: DiagramLink[];
  sections?: { type: string; nodes: DiagramNode[] }[];
};

export type Diagram = {
  version: 2;
  query: string;
  total: number;
  matched: string[];
  schema: {
    edges: Record<string, string>;
    types: Record<
      string,
      { top_level: boolean; edges: Record<string, string[]> }
    >;
  };
  // detached is OpenAPI only.
  cards: (DiagramNode & { layer: number; detached?: boolean })[];
  layers: { index: number; card_ids: string[]; types: string[] }[];
};

/** core.lineage: per field asked for, the graph of what it is built from. */
export type LineageResult = {
  results: {
    target: { parent: string; child: string };
    query: string;
    error?: string; // OpenAPI only
    diagram?: Diagram;
  }[];
};

/**
 * One entity of core.search's answer, { query, total, entities }. anfra's
 * OpenAPI leaves this answer untyped, so the shape is the recorded one's.
 */
export type EngineSearchHit = {
  entity_id: string;
  type: string;
  source: string;
  display_name: string;
  properties: { fqn: string; name: string } & Record<string, unknown>;
};

type TraceLoc = { filePath: string; line?: number; column?: number };

/**
 * core.validate: valid is false on any compile error or any report of severity
 * "error", as anfra's internal/aml/validate.go decides it. The shapes are from
 * core.validate.json (a valid repo) and core.validate.broken.json (a broken
 * one, which has both kinds of error at once).
 */
export type ValidateResult = {
  valid: boolean;
  diagnostics: CompileError[];
  reports: {
    type: string;
    validator: string;
    severity: string;
    message: string;
    fqn: string;
    filePath: string;
    /** 103 in the recorded answer; the OpenAPI gives it no type. */
    code?: unknown;
    trace?: { kind: string; name: string; loc?: TraceLoc }[];
  }[];
};

export type StatusResult = {
  repo: { id: string; logs?: string };
  server: {
    state: "healthy" | "degraded" | "not_running";
    url?: string;
    instance_id?: string;
    version?: string;
    /** "ok", or why the sidecar does not answer (objects since 0.28.0). */
    sidecars?: { node: { health: string }; "canal-query": { health: string } };
  };
};
