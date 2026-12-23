/**
 * For the app's server: who is asking, may they do this, and what are their
 * numbers.
 *
 *   const { person } = metricsBook({ stack, origin });
 *   const who = await person(request);   // throws Refused: 401 or 503
 *   need(who, "edit_orders");            // throws Refused: 403
 *
 * Call both on every request that reads or changes something. A button the page
 * hides protects nothing.
 *
 *   const { provides } = metricsBook({ stack, origin });
 *   return provides(request, "on_order", ({ keys }) => onOrder(keys));
 *
 * answers a part under `provides`, which a page of the project asks for from
 * the person's browser.
 *
 *   const figures = numbers({ stack, app: "purchasing", key });
 *   await figures.for(who).read("stock", { keys: ["A-1"] }); // the person's
 */
import {
  createRemoteJWKSet,
  customFetch,
  errors,
  jwtVerify,
  type JWTPayload,
} from "jose";
import type { ReadAnswer, ReadAsk } from "./browser.js";

export type {
  ReadAnswer,
  ReadAsk,
  ReadCell,
  ReadColumn,
  ReadValue,
} from "./browser.js";

/** The contract this package speaks, as `contract` in apps/<name>.yml names it. */
const CONTRACT = "trial-1";

/** The person in front of the app, as Metrics Book signed it a minute ago or less. */
export type Person = {
  /** Stable: store this one. An email address and a name can change. */
  id: string;
  email: string;
  name: string;
  /** The app's own permissions that the person holds now. */
  permissions: readonly string[];
  /** The assigned values the app's file lists under `attributes`. */
  attributes: Readonly<Record<string, readonly string[]>>;
  /** One id for this opening of the app, for the app's own log. */
  visit: string;
};

/** One cell of a part: null, or a value of the column's declared type. */
export type PartValue = string | number | boolean | null;

/** A part's answer: by the row's key, then by column name. */
export type PartRows = Readonly<
  Record<string, Readonly<Record<string, PartValue>>>
>;

/** What a page asks of a part: who is looking, and the keys of its rows. */
export type PartAsk = { person: Person; keys: readonly string[] };

/** What a refused call answers, as JSON. */
export type Refusal = {
  error: "invalid_token" | "missing_permission" | "keys_unavailable";
  message: string;
  /** With `missing_permission`: the one the person lacks. */
  permission?: string;
};

/** Thrown by `person` and `need`. Answer it with `response()`, or `status` and `body`. */
export class Refused extends Error {
  /** 401 for the token, 403 for a permission, 503 when the keys cannot be read. */
  readonly status: 401 | 403 | 503;
  readonly body: Refusal;
  constructor(status: 401 | 403 | 503, body: Refusal, cause?: unknown) {
    super(body.message, { cause });
    this.name = "Refused";
    this.status = status;
    this.body = body;
  }
  response(): Response {
    return Response.json(this.body, {
      status: this.status,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

/** A web `Request`, a Node `IncomingMessage`, or anything with their headers. */
type WithHeaders = {
  headers:
    Headers | Readonly<Record<string, string | readonly string[] | undefined>>;
};

const TOKEN_TYPE = "mb-app+jwt";
/** The token each person came with, to ask for their numbers with it. */
const tokens = new WeakMap<Person, string>();
/** The clocks of two servers differ. A token outlives itself by this and no more. */
const LEEWAY_SECONDS = 30;

/** After a read of the keys that failed, no other for this long. */
const QUIET_MS = 5_000;

const LOOPBACK = /^(?:localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1|\[::1\])$/u;

/** An address as a browser writes an origin; https, or http on this machine. */
function exactOrigin(name: string, value: string): string {
  const url = URL.parse(value);
  if (
    url?.origin !== value ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && LOOPBACK.test(url.hostname))
    )
  )
    throw new Error(
      `${name} must be an exact origin such as https://metrics.example.com, with no path or trailing slash; http is for localhost alone`,
    );
  return value;
}

const invalid = (reason: string, cause?: unknown) =>
  new Refused(
    401,
    { error: "invalid_token", message: `The token was refused: ${reason}.` },
    cause,
  );

function bearer({ headers }: WithHeaders): string {
  const value =
    headers instanceof Headers
      ? headers.get("authorization")
      : headers.authorization;
  const token =
    typeof value === "string"
      ? /^Bearer ([\w-]+\.[\w-]+\.[\w-]*)$/iu.exec(value)?.[1]
      : undefined;
  if (token === undefined)
    throw invalid("send it as Authorization: Bearer <token>");
  return token;
}

const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

/** The keys of one request, and the longest body they may come in. */
const MAX_KEYS = 200;
const MAX_ASK_BYTES = 256 * 1024;

/** The body as text, or nothing when it is longer than the limit. */
async function boundedBody(request: Request): Promise<string | undefined> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_ASK_BYTES) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** The keys a page asks about, or nothing for any other body. */
function askedKeys(text: string): string[] | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null) return undefined;
  const { contract, keys } = body as { contract?: unknown; keys?: unknown };
  return contract === CONTRACT && texts(keys) && keys.length <= MAX_KEYS
    ? keys
    : undefined;
}

/** The claims a person is made of. Each is required: one that is missing refuses. */
function readPerson(claims: JWTPayload): Person {
  const { sub, email, name, permissions, attributes, visit } = claims;
  if (typeof sub !== "string" || sub === "") throw invalid('no "sub" claim');
  if (typeof email !== "string") throw invalid('no "email" claim');
  if (typeof name !== "string") throw invalid('no "name" claim');
  if (typeof visit !== "string" || visit === "")
    throw invalid('no "visit" claim');
  if (!texts(permissions)) throw invalid('no "permissions" claim');
  if (
    typeof attributes !== "object" ||
    attributes === null ||
    Array.isArray(attributes) ||
    !Object.values(attributes).every(texts)
  )
    throw invalid('no "attributes" claim');
  return {
    id: sub,
    email,
    name,
    permissions,
    attributes: attributes as Record<string, string[]>,
    visit,
  };
}

/**
 * The check for one app. Make it once, when the server starts: it keeps the
 * public keys for ten minutes, and reads them again at most every 30 seconds
 * when a token names a key it does not know. While the keys cannot be read it
 * asks for them every 5 seconds at most, however many requests arrive.
 */
export function metricsBook({
  stack,
  origin,
  keys = `${stack}/api/auth/jwks`,
}: {
  /** Your Metrics Book: `https://metrics.example.com`. */
  stack: string;
  /** This app's own origin, as `origin` in apps/<name>.yml or APP_ORIGINS has it. */
  origin: string;
  /** Where the public keys are, when a test serves its own. */
  keys?: string;
}): {
  person: (request: WithHeaders) => Promise<Person>;
  /** Who is looking at a page that shows a part: its token alone, `part:<name>`. */
  part: (request: WithHeaders, name: string) => Promise<Person>;
  /** Answers a whole request for a part: the preflight, the token and the keys. */
  provides: (
    request: Request,
    name: string,
    answer: (ask: PartAsk) => PartRows | Promise<PartRows>,
  ) => Promise<Response>;
} {
  const issuer = exactOrigin("stack", stack);
  const audience = exactOrigin("origin", origin);
  const address = new URL(keys);
  exactOrigin("the origin of keys", address.origin);
  // Of a clock that only runs forward: a corrected one must not close the app.
  let quietUntil = 0;
  const quiet = new Error("the keys could not be read a moment ago");
  const keySet = createRemoteJWKSet(address, {
    timeoutDuration: 5_000,
    cooldownDuration: 30_000,
    cacheMaxAge: 600_000,
    [customFetch]: (url, options) =>
      performance.now() < quietUntil
        ? Promise.reject(quiet)
        : fetch(url, options),
  });
  /** The person of a token for exactly this use. */
  const verify = async (request: WithHeaders, use: string) => {
    const token = bearer(request);
    const { payload, protectedHeader } = await jwtVerify(token, keySet, {
      algorithms: ["EdDSA"],
      issuer,
      audience,
      clockTolerance: LEEWAY_SECONDS,
      requiredClaims: ["iat", "exp", "jti"],
    }).catch((cause: unknown) => {
      // An error of the token has a code of its own. The plain one is the
      // key address answering something else than keys.
      if (
        cause instanceof errors.JOSEError &&
        cause.code !== errors.JOSEError.code &&
        cause.code !== errors.JWKSTimeout.code &&
        cause.code !== errors.JWKSInvalid.code
      )
        throw invalid(cause.message, cause);
      // Only a read that failed starts the quiet, not one the quiet refused:
      // a flood of bad tokens could keep it going after the keys are back.
      if (cause !== quiet && performance.now() >= quietUntil)
        quietUntil = performance.now() + QUIET_MS;
      throw new Refused(
        503,
        {
          error: "keys_unavailable",
          message:
            "The keys of Metrics Book could not be read, so nobody can be let in. Try again.",
        },
        cause,
      );
    });
    if (protectedHeader.typ !== TOKEN_TYPE)
      throw invalid(`its type is not ${TOKEN_TYPE}`);
    if (typeof protectedHeader.kid !== "string")
      throw invalid("it names no key");
    // One audience, written as a string: a token for two apps is no app's.
    if (payload.aud !== audience) throw invalid("it is for another app");
    if (payload.use !== use) throw invalid(`its "use" is not ${use}`);
    if (payload.contract !== CONTRACT)
      throw invalid(`its contract is not ${CONTRACT}`);
    return { who: readPerson(payload), token };
  };
  const part = async (request: WithHeaders, name: string) =>
    (await verify(request, `part:${name}`)).who;
  // The page's browser asks from Metrics Book's origin and no other, with no
  // cookie: no Access-Control-Allow-Credentials, ever.
  const shared = {
    "Access-Control-Allow-Origin": issuer,
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  const refuse = (status: number, message: string) =>
    Response.json(
      { error: "invalid_request", message },
      { status, headers: shared },
    );
  return {
    async person(request) {
      const { who, token } = await verify(request, "app");
      tokens.set(who, token);
      return who;
    },
    part,
    async provides(request, name, answer) {
      if (request.method === "OPTIONS")
        return new Response(null, {
          status: 204,
          headers: {
            ...shared,
            "Access-Control-Allow-Methods": "POST",
            "Access-Control-Allow-Headers": "authorization, content-type",
            "Access-Control-Max-Age": "600",
          },
        });
      if (request.method !== "POST")
        return refuse(405, "Ask a part with POST.");
      try {
        const person = await part(request, name);
        const text = await boundedBody(request);
        if (text === undefined) return refuse(413, "The request is too large.");
        const keys = askedKeys(text);
        if (keys === undefined)
          return refuse(
            400,
            `Send {"contract": "${CONTRACT}", "keys": [...]} with at most ${String(MAX_KEYS)} text keys.`,
          );
        const found = await answer({ person, keys });
        // Only what was asked leaves, whatever the app looked up.
        const rows = Object.fromEntries(
          keys.flatMap((key) =>
            Object.hasOwn(found, key) ? [[key, found[key]]] : [],
          ),
        );
        return Response.json({ rows }, { headers: shared });
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        return Response.json(error.body, {
          status: error.status,
          headers: shared,
        });
      }
    },
  };
}

/** Refuses with 403 unless the person holds the permission, by its name in apps/<name>.yml. */
export function need(person: Person, permission: string): void {
  if (!person.permissions.includes(permission))
    throw new Refused(403, {
      error: "missing_permission",
      message: `You can't do this. Ask an administrator for: ${permission}.`,
      permission,
    });
}

/** Thrown when Metrics Book refuses a read. `code` is stable, as its API names it. */
export class ReadRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ReadRefused";
    this.status = status;
    this.code = code;
  }
}

/** How long one read may take. */
const READ_MS = 30_000;

export type Reader = {
  read(name: string, ask?: ReadAsk): Promise<ReadAnswer>;
};

/**
 * The reads apps/<app>.yml declares, asked by the app's server. `for(person)`
 * answers with that person's rows and masks: use it for anything done for them.
 * `read` alone answers as the app's service account, for work no person waits
 * for. A person's numbers can be asked while their token lives, a minute.
 */
export function numbers({
  stack,
  app,
  key,
}: {
  /** Your Metrics Book: `https://metrics.example.com`. */
  stack: string;
  /** The app's name, as apps/<name>.yml has it. */
  app: string;
  /** The API key of the app's service account, from the server's environment. */
  key: string;
}): Reader & { for(person: Person): Reader } {
  const origin = exactOrigin("stack", stack);
  const address = (name: string) =>
    `${origin}/api/v1/apps/${encodeURIComponent(app)}/reads/${encodeURIComponent(name)}`;
  const ask = async (
    token: string | undefined,
    name: string,
    what: ReadAsk = {},
  ): Promise<ReadAnswer> => {
    const response = await fetch(address(name), {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        ...(token !== undefined && { "metrics-book-person": token }),
      },
      body: JSON.stringify(what),
      // Neither the key nor the token follows anywhere else.
      redirect: "error",
      signal: AbortSignal.timeout(READ_MS),
    });
    const body = (await response.json().catch(() => null)) as
      (ReadAnswer & { error?: unknown; message?: unknown }) | null;
    if (!response.ok || body === null)
      throw new ReadRefused(
        response.status,
        typeof body?.error === "string" ? body.error : "unknown",
        typeof body?.message === "string"
          ? body.message
          : `Metrics Book answered ${String(response.status)}.`,
      );
    return body;
  };
  return {
    read: (name, what) => ask(undefined, name, what),
    for(person) {
      const token = tokens.get(person);
      if (token === undefined)
        throw new Error(
          "Pass the Person that person(request) gave you, not a copy of it",
        );
      return {
        async read(name, what) {
          const answer = await ask(token, name, what);
          // Never another's numbers for this person.
          if (answer.for.kind !== "person" || answer.for.id !== person.id)
            throw new ReadRefused(
              502,
              "other_reader",
              "Metrics Book answered for someone else.",
            );
          return answer;
        },
      };
    },
  };
}
