import createClient from "openapi-fetch";
import type { paths } from "./schema.js";

export type { Client, MethodResponse } from "openapi-fetch";
export type {
  $defs,
  components,
  operations,
  paths,
  webhooks,
} from "./schema.js";

export interface Refusal {
  field: string | null;
  value: string | number | boolean | null;
  rule: string | null;
  suggestion: string | null;
  /** The query engine's own message, redacted by the api. */
  engine?: string;
}

/**
 * A failed call, with the sentence a person reads. kind is the api's own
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

/** The plain-http origins a token may go to: this machine's own. */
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
export async function read<T>(request: Promise<Answer<T>>): Promise<T> {
  let answer: Answer<T>;
  try {
    answer = await request;
  } catch (error) {
    // fetch rejects with a TypeError only when no answer arrived. The
    // caller's token function failing is its own error, whatever its type.
    if (!(error instanceof TypeError) || tokenFailures.has(error)) throw error;
    throw new ApiError(
      0,
      "unreachable",
      "The server could not be reached. Check your connection, then reload the page.",
      { cause: error },
    );
  }
  const { data, error, response } = answer;
  if (response.ok && data !== undefined) return data;
  const wait = Number(response.headers.get("Retry-After"));
  throw failed(
    response.status,
    error,
    Number.isFinite(wait) && wait > 0 ? wait : undefined,
  );
}

/** The sentence for the one refusal the api sends with a code and no message. */
export const READ_ONLY_VIEW =
  "You are viewing as another person, which is read only, or that view has ended. Return to your account to do this.";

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
): ApiError {
  if (typeof body === "object" && body !== null) {
    const code = text(body, "code");
    const error = text(body, "error");
    const message = text(body, "message");
    const value: unknown = Reflect.get(body, "value");
    const detail: Refusal = {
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
    const engine: unknown = Reflect.get(body, "detail");
    if (typeof engine === "object" && engine !== null) {
      const said = text(engine, "message");
      if (said !== undefined) detail.engine = said;
    }
    if (code === "access.impersonation_read_only")
      return new ApiError(
        status,
        code,
        message ?? READ_ONLY_VIEW,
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
    `The server answered ${String(status)} without saying why. Reload the page; if it happens again, the api's log has the reason.`,
    undefined,
    retryAfter,
  );
}
