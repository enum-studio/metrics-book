import type { EngineDetail } from "../semantic/engine-errors.js";
import type { ShownRow } from "./action-row-shown.js";
import {
  isNotFoundCode,
  NOT_FOUND_REFUSALS,
  type NotFoundCode,
  type ServiceCode,
} from "./codes.js";

/** One of the queries that together answer what one query answers wrong. */
export type ApartGroup = {
  /** Where its measures stand in the query that was refused. */
  places: readonly number[];
  /**
   * Its measures only repeat totals, so it brings no row of its own: the
   * places of the breakdowns that split them, none where all rows share one.
   */
  repeats?: readonly number[] | undefined;
};

/** The fields a refusal carries besides its code and message, as the CLI's do. */
export type RefusalDetail = {
  team?: string;
  /** The input that was refused. */
  field?: string;
  /** What was measured, when it is safe to say; never set on a not-found code. */
  value?: string | number | boolean;
  /** The rule the input broke. */
  rule?: string;
  /** What would pass. */
  suggestion?: string;
  /** The queries to send instead, for the web app's own blocks. */
  apart?: readonly ApartGroup[];
  /** The query engine's own error, redacted (semantic/engine-errors.ts). */
  detail?: EngineDetail;
  /** A press's row: its name and the values it would send, for who has to confirm them. */
  row?: ShownRow;
  /** The columns the refusal is about, with what the catalog calls each. */
  columns?: RefusedColumn[];
};
export type RefusedColumn = { name: string; label?: string };

/** True only while notFound builds its error: the one way to make a not-found refusal. */
let buildingNotFound = false;

/**
 * A refusal an agent can act on. The code is stable and the message says what
 * to do next; neither says why a dataset is hidden, since a hidden dataset
 * answers exactly like a missing one. The detail is null where unknown.
 */
export class ServiceError extends Error {
  readonly team: string | undefined;
  readonly field: string | null;
  readonly value: string | number | boolean | null;
  readonly rule: string | null;
  readonly suggestion: string | null;
  readonly apart: readonly ApartGroup[] | undefined;
  readonly detail: EngineDetail | undefined;
  readonly row: ShownRow | undefined;
  readonly columns: readonly RefusedColumn[] | undefined;

  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429 | 500 | 501 | 502 | 503,
    /** A code from codes.ts. */
    readonly code: ServiceCode,
    message: string,
    /** Seconds to wait before retrying a temporary refusal. */
    readonly retryAfter?: number,
    options: RefusalDetail & { cause?: unknown } = {},
  ) {
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    // Every not-found refusal has the same bytes whatever was asked for, so a
    // hidden item cannot be told from a missing one: only notFound builds one.
    if (isNotFoundCode(code) && !buildingNotFound)
      throw new TypeError(`${code} is made by notFound(), and only by it`);
    this.name = "ServiceError";
    this.team = options.team;
    this.field = options.field ?? null;
    this.value = options.value ?? null;
    this.rule = options.rule ?? null;
    this.suggestion = options.suggestion ?? null;
    this.apart = options.apart;
    this.detail = options.detail;
    this.row = options.row;
    this.columns = options.columns;
  }
}

/**
 * The refusal for an item that is missing or that the caller may not see, from
 * the fixed strings of codes.ts. It takes no item and no text, so it cannot
 * name one, and every use of a code answers with the same bytes.
 */
export function notFound(code: NotFoundCode): ServiceError {
  const { message, field, suggestion } = NOT_FOUND_REFUSALS[code];
  buildingNotFound = true;
  try {
    return new ServiceError(404, code, message, undefined, {
      field,
      ...(code === "ops_not_found" && {
        rule: "Operational evidence must exist and be visible to this caller.",
      }),
      suggestion,
    });
  } finally {
    buildingNotFound = false;
  }
}

/** The audit row's request id of a refusal the query service recorded. */
const auditRequests = new WeakMap<ServiceError, string>();

/** Marks a refusal with the request id its audit row was written under. */
export function auditedAs(
  error: ServiceError,
  requestId: string,
): ServiceError {
  if (!auditRequests.has(error)) auditRequests.set(error, requestId);
  return error;
}

/** The request id of the audit row a refusal was recorded under, if any. */
export const auditRequestOf = (error: ServiceError) => auditRequests.get(error);

/** The api cannot decide or record a request: a temporary refusal. */
export const unavailable = (cause?: unknown) =>
  new ServiceError(
    503,
    "unavailable",
    "The api cannot decide or record this request right now. Retry in a few seconds.",
    5,
    {
      field: "request",
      value: "unavailable",
      rule: "Required services and audit persistence must be available.",
      suggestion: "Retry in a few seconds.",
      ...(cause === undefined ? {} : { cause }),
    },
  );
