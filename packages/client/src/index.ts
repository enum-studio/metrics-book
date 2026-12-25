import createClient from "openapi-fetch";
import { REFUSAL_CODES } from "./refusal-codes.js";
import type { components, paths } from "./schema.js";

export type { Client, MethodResponse } from "openapi-fetch";
export type {
  $defs,
  components,
  operations,
  paths,
  webhooks,
} from "./schema.js";

/**
 * Every code the API's own refusals carry in `error`, as the OpenAPI document
 * lists them (not_found, metric_values.not_offered, ...). Generated with the
 * rest of the types, so it is the union of the API's version, never a second
 * list.
 */
export type RefusalCode = components["schemas"]["Refusal"]["error"];

const KNOWN_CODES: ReadonlySet<string> = new Set(REFUSAL_CODES);

/** Whether `code` is one of the API's refusal codes (RefusalCode). */
export function isRefusalCode(code: string): code is RefusalCode {
  return KNOWN_CODES.has(code);
}

export interface Refusal {
  /** The API's own code when the answer is its refusal; absent for any other answer. */
  error?: RefusalCode;
  field: string | null;
  value: string | number | boolean | null;
  rule: string | null;
  suggestion: string | null;
  /** With measures_not_together: the queries to send instead. */
  apart?: components["schemas"]["Refusal"]["apart"];
  /** The query engine's own message, redacted by the api. */
  engine?: string;
  /**
   * The row an action is for: its name, and the values that one with `from_row`
   * would send, where the API asks the person to confirm them. They are the person's to read: nothing
   * passes them on or keeps them.
   */
  row?: LeavingRow;
  /** The columns of the row that a press is refused for, with the label the catalog has. */
  columns?: RefusedColumns;
}

type RefusedColumns = NonNullable<components["schemas"]["Refusal"]["columns"]>;

/** The row an action is for, and what it sends of it, with the digest that confirms both. */
export type LeavingRow = NonNullable<components["schemas"]["Refusal"]["row"]>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isRowName = (value: unknown) =>
  isRecord(value) &&
  typeof value.dimension === "string" &&
  typeof value.hidden === "boolean" &&
  (value.text === null || typeof value.text === "string");

/** The row of a refusal, whole or not at all: a column left out would go unseen. */
const isLeavingRow = (value: unknown): value is LeavingRow =>
  isRecord(value) &&
  typeof value.read_at === "string" &&
  typeof value.digest === "string" &&
  (value.name === undefined || isRowName(value.name)) &&
  Array.isArray(value.columns) &&
  value.columns.every(
    (column: unknown) =>
      isRecord(column) &&
      typeof column.name === "string" &&
      (column.label === undefined || typeof column.label === "string") &&
      (column.format === undefined || typeof column.format === "string") &&
      (column.type === null || typeof column.type === "string") &&
      (column.value === null ||
        typeof column.value === "string" ||
        typeof column.value === "boolean"),
  );

const isRefusedColumns = (value: unknown): value is RefusedColumns =>
  Array.isArray(value) &&
  value.every(
    (column: unknown) =>
      isRecord(column) &&
      typeof column.name === "string" &&
      (column.label === undefined || typeof column.label === "string"),
  );

/**
 * The sentences the package writes itself, for the three answers that carry
 * none of the API's. They name no page and no log, so a server can use them
 * as they are; an app passes its own to `read` and `failed`.
 */
export interface Wording {
  /** No answer arrived. */
  unreachable: string;
  /** The answer was not the API's refusal. */
  unknown: (status: number) => string;
  /** The API refused with a code and no sentence: the person is viewed read only, or that view ended. */
  readOnlyView: string;
}

export const NEUTRAL_WORDING: Wording = {
  unreachable: "The server could not be reached.",
  unknown: (status) =>
    `The server answered ${String(status)} without saying why.`,
  readOnlyView:
    "The server refused this change: the view is read only, or the view has ended.",
};

/**
 * A failed call, with a sentence to show. kind is the api's own
 * error code (not_found, metric_values.not_offered, ...), "unknown" when the
 * answer was not the api's refusal, and "unreachable" when no answer came.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    message: string,
    options?: ErrorOptions,
    readonly retryAfter?: number,
    /** What the refusal measured and what would pass, when the api said. */
    readonly detail?: Refusal,
  ) {
    super(message, options);
    this.name = "ApiError";
  }
}

export interface ApiOptions {
  /** The stack's origin, such as https://metrics.example.com, or "" on the stack's own pages. */
  baseUrl: string;
  fetch?: (request: Request) => Promise<Response>;
  /**
   * The current access token of a declared app or a service account. Called
   * before every request, and awaited, so a caller that refreshes the token
   * returns the fresh one. With a token the request carries
   * `Authorization: Bearer` and never a cookie; without one it carries the
   * session cookie of the stack's own pages.
   */
  token?: () => string | Promise<string>;
}

/**
 * The plain-http origins a token may go to: this machine's own. The same list
 * is LOCAL_HOSTS in apps/cli/src/metrics_book/project/apps.py (mb check) and
 * in apps/api/src/access/declared-apps.ts (the api at start), for the redirect
 * URIs and origins of a declared app; apps/api/src/access/declared-apps.test.ts
 * keeps the three equal.
 */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Errors the caller's token function threw, which read() passes on as they are. */
const tokenFailures = new WeakSet<object>();

/**
 * Refuses a URL that would send a bearer token in the clear: anything but
 * https, except http to localhost, 127.0.0.1 or [::1] on any port. createApi
 * checks its baseUrl, and every request checks its own URL, because
 * openapi-fetch takes a different baseUrl on each call.
 */
function refuseCleartext(target: string): void {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new Error(
      `createApi with a token needs an absolute https baseUrl, such as https://metrics.example.com; got "${target}".`,
    );
  }
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return;
  throw new Error(
    `createApi with a token sends it only over https, or plain http to localhost, 127.0.0.1 or [::1]; got "${url.origin}". Use the stack's https origin.`,
  );
}

/** A client of /api/v1, typed from apps/api/openapi.json of the same version. */
export function createApi({ token, ...options }: ApiOptions) {
  if (token === undefined)
    return createClient<paths>({ ...options, credentials: "include" });
  refuseCleartext(options.baseUrl);
  const client = createClient<paths>({ ...options, credentials: "omit" });
  client.use({
    async onRequest({ request }) {
      // Before the token is asked for: a per-request baseUrl skips the check above.
      refuseCleartext(request.url);
      let value: string;
      try {
        value = await token();
      } catch (error) {
        if (typeof error === "object" && error !== null)
          tokenFailures.add(error);
        throw error;
      }
      if (typeof value !== "string" || value === "")
        throw new Error("The token function returned no access token.");
      request.headers.set("Authorization", `Bearer ${value}`);
      return request;
    },
  });
  return client;
}

type Answer<T> = { data?: T; error?: unknown; response: Response };

/** The data of a call that succeeded, or an ApiError that says what went wrong. */
export async function read<T>(
  request: Promise<Answer<T>>,
  wording: Wording = NEUTRAL_WORDING,
): Promise<T> {
  let answer: Answer<T>;
  try {
    answer = await request;
  } catch (error) {
    // fetch rejects with a TypeError only when no answer arrived. The
    // caller's token function failing is its own error, whatever its type.
    if (!(error instanceof TypeError) || tokenFailures.has(error)) throw error;
    throw new ApiError(0, "unreachable", wording.unreachable, { cause: error });
  }
  const { data, error, response } = answer;
  if (response.ok && data !== undefined) return data;
  const wait = Number(response.headers.get("Retry-After"));
  throw failed(
    response.status,
    error,
    Number.isFinite(wait) && wait > 0 ? wait : undefined,
    wording,
  );
}

function text(body: object, key: string): string | undefined {
  const value: unknown = Reflect.get(body, key);
  return typeof value === "string" ? value : undefined;
}

/**
 * The api's refusal as an ApiError: its code, its sentence and what would
 * pass, or the status when it gave neither. The api answers in three shapes:
 * its own refusal (error, message, field, value, rule, suggestion), Better
 * Auth's (code, message), and the read-only view's (error, code).
 */
export function failed(
  status: number,
  body: unknown,
  retryAfter?: number,
  wording: Wording = NEUTRAL_WORDING,
): ApiError {
  if (typeof body === "object" && body !== null) {
    const code = text(body, "code");
    const error = text(body, "error");
    const message = text(body, "message");
    const value: unknown = Reflect.get(body, "value");
    const detail: Refusal = {
      // The API's own code, whether or not the body has a suggestion beside
      // it (a rate limit has none); any other body's `error`, such as an
      // OAuth error, stays out, so `error` is always a RefusalCode.
      ...(error !== undefined && isRefusalCode(error) && { error }),
      field: text(body, "field") ?? null,
      value:
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
          ? value
          : null,
      rule: text(body, "rule") ?? null,
      suggestion: text(body, "suggestion") ?? null,
    };
    const apart: unknown = Reflect.get(body, "apart");
    if (error !== undefined && isRefusalCode(error) && Array.isArray(apart))
      detail.apart = apart as NonNullable<Refusal["apart"]>;
    const row: unknown = Reflect.get(body, "row");
    if (isLeavingRow(row)) detail.row = row;
    const columns: unknown = Reflect.get(body, "columns");
    if (isRefusedColumns(columns)) detail.columns = columns;
    const engine: unknown = Reflect.get(body, "detail");
    if (typeof engine === "object" && engine !== null) {
      const said = text(engine, "message");
      if (said !== undefined) detail.engine = said;
    }
    if (code === "access.impersonation_read_only")
      return new ApiError(
        status,
        code,
        message ?? wording.readOnlyView,
        undefined,
        retryAfter,
        detail,
      );
    const kind = error ?? code;
    if (kind !== undefined && message !== undefined)
      return new ApiError(status, kind, message, undefined, retryAfter, detail);
  }
  return new ApiError(
    status,
    "unknown",
    wording.unknown(status),
    undefined,
    retryAfter,
  );
}
