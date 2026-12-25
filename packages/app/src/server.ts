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
 *   const { session } = metricsBook({ stack, origin });
 *   if (path === "/metrics-book/session") return session(request);
 *
 * lets `mb.session` in the page keep the person signed in with a cookie, for an
 * app that draws its pages on its server. `person` then takes that too.
 *
 *   const figures = numbers({ stack, app: "purchasing", key });
 *   await figures.for(who).read("stock", { keys: ["A-1"] }); // the person's
 *
 *   const orders = feed({ token: process.env.METRICS_BOOK_FEED_TOKEN });
 *   return orders(request, ({ after, limit }) => changedOrders(after, limit));
 *
 * gives a table to the warehouse, and
 *
 *   const waiting = work({ stack, app: "purchasing", key });
 *   await waiting.set("order_to_approve", "PO-1042", { for: ..., title, open });
 *
 * tells people that something waits.
 *
 *   const operation = operations({ key, stack, origin, store });
 *   return operation(
 *     request,
 *     { name: "receive_order", permission: "edit_orders" },
 *     (call, tx) => ({ body: receive(tx, call.key, call.person.id) }),
 *   );
 *
 * carries out an operation that an action of the project calls, once.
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

/**
 * The person in front of the app, as Metrics Book signed it 90 seconds ago or less
 * by this server's clock.
 */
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
  /**
   * Set for a visitor of an open demo, who has no sign-in and no address. Their id
   * lasts a day. Only an app that said `guests: true` ever gets one.
   */
  guest?: true;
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
  /** Without it a request that comes with the cookie counts as a change. */
  method?: string | undefined;
};

const TOKEN_TYPE = "mb-app+jwt";
/** What a guest's token is for, and what their id begins with. No person's does. */
const GUEST = "guest";
/** The token each person came with, to ask for their numbers with it. */
const tokens = new WeakMap<Person, string>();
/** The clocks of two servers differ. A token outlives itself by this and no more. */
const LEEWAY_SECONDS = 30;

/** Holds the page's newest token. No page of another host can set a name of `__Host-`. */
const COOKIE = "__Host-mb_app";
/** Names the person a page knew, on its call that drops the cookie. */
const KNOWN = "mb-person";
/**
 * As the cookie a token is good for this long after it was made, as it is in the
 * header. With a clock that is 30 seconds behind that is two minutes, which is how
 * long a right that was taken away can still work.
 */
const COOKIE_SECONDS = 90;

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

function header({ headers }: WithHeaders, name: string): string | undefined {
  const value =
    headers instanceof Headers
      ? (headers.get(name) ?? undefined)
      : headers[name];
  return typeof value === "object" ? value.join(", ") : value;
}

function bearer(request: WithHeaders): string {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]*)$/iu.exec(
    header(request, "authorization") ?? "",
  )?.[1];
  if (token === undefined)
    throw invalid("send it as Authorization: Bearer <token>");
  return token;
}

/** The token the browser holds for this app, if any. */
function cookie(request: WithHeaders): string | undefined {
  const [held, second] = (header(request, "cookie") ?? "")
    .split(";")
    // Not trim(): it also strips characters a browser takes for part of a name, and
    // a page of another host can set "\u00a0__Host-mb_app".
    .map((each) => each.replace(/^[ \t]+|[ \t]+$/gu, ""))
    .filter((each) => each.startsWith(`${COOKIE}=`));
  if (second !== undefined) throw invalid("it came in two cookies");
  return held?.slice(COOKIE.length + 1);
}

/** The cookie as it is set, and with no token and 0 seconds as it is dropped. */
const setCookie = (token: string, seconds: number) =>
  `${COOKIE}=${token}; Path=/; Max-Age=${String(seconds)}; HttpOnly; Secure; SameSite=None; Partitioned`;

const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

/** The keys of one request, and the longest body they may come in. */
const MAX_KEYS = 200;
const MAX_ASK_BYTES = 256 * 1024;

/** The body as text, or nothing when it is longer than the limit. */
async function boundedBody(
  request: Request,
  limit = MAX_ASK_BYTES,
): Promise<string | undefined> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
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
  guests = false,
}: {
  /** Your Metrics Book: `https://metrics.example.com`. */
  stack: string;
  /** This app's own origin, as `origin` in apps/<name>.yml or APP_ORIGINS has it. */
  origin: string;
  /** Where the public keys are, when a test serves its own. */
  keys?: string;
  /**
   * Also takes the visitors of an open demo, where a permission of the app says
   * `guests: true`. Without it `person` refuses them, since code that keeps
   * something for a person has to know that this is none: look at `person.guest`.
   */
  guests?: boolean;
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
  /**
   * Answers a whole request at the one path `mb.session` of the page is given: it
   * trades a new token for the cookie, says whose the cookie is, and drops it. It
   * takes what `person` takes, and Node's own server writes the answer back itself.
   */
  session: (request: WithHeaders) => Promise<Response>;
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
  /** The person of a token for exactly one of these uses, and when it was made. */
  const verify = async (token: string, ...uses: string[]) => {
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
    if (typeof payload.use !== "string" || !uses.includes(payload.use))
      throw invalid(`its "use" is not ${uses.join(" or ")}`);
    if (payload.contract !== CONTRACT)
      throw invalid(`its contract is not ${CONTRACT}`);
    const who = readPerson(payload);
    const guest = payload.use === GUEST;
    if (who.id.startsWith(`${GUEST}:`) !== guest)
      throw invalid("a guest's id and its use go together");
    if (guest) who.guest = true;
    return { who, token, made: payload.iat };
  };
  const part = async (request: WithHeaders, name: string) =>
    (await verify(bearer(request), `part:${name}`)).who;
  /** Seconds since a token was made, by this server's clock. */
  const age = (made: number | undefined) => {
    if (typeof made !== "number") throw invalid('no "iat" claim');
    return Math.floor(Date.now() / 1000) - made;
  };
  /** The person of the cookie: a token like any other, also held to when it was made. */
  const visitor = async (held: string) => {
    const found = await verify(held, "app");
    const seconds = age(found.made);
    if (seconds >= COOKIE_SECONDS || seconds < -LEEWAY_SECONDS)
      throw invalid("the cookie was not renewed in time");
    return found;
  };
  /** The id of the cookie's person, or null without one. */
  const holder = async (request: WithHeaders) => {
    const held = cookie(request);
    return held === undefined ? null : (await visitor(held)).who.id;
  };
  /**
   * The browser sends the cookie for a page of another host too, so the Origin
   * says which page asks. A read may come without one, as a link does. An upgrade
   * is a GET that can go on to change something, so it counts as a change.
   */
  const ownPage = (request: WithHeaders) => {
    const from = header(request, "origin");
    const reads =
      (request.method === "GET" || request.method === "HEAD") &&
      header(request, "upgrade") === undefined;
    if (from === undefined ? !reads : from !== audience)
      throw invalid(
        `with the cookie a change is taken from a page of ${audience} alone, by its Origin`,
      );
  };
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
      const held = cookie(request);
      let found;
      // The token of the call always wins, also over a cookie that is newer.
      if (held === undefined || header(request, "authorization") !== undefined)
        found = await verify(
          bearer(request),
          "app",
          ...(guests ? [GUEST] : []),
        );
      else {
        ownPage(request);
        found = await visitor(held);
      }
      if (held !== undefined && held !== found.token) {
        // A cookie that is over is nobody's. One of somebody else says that two
        // people are mixed up in this request, so it is neither's.
        const other = await visitor(held).catch((error: unknown) => {
          if (error instanceof Refused && error.status === 401)
            return undefined;
          throw error;
        });
        if (other !== undefined && other.who.id !== found.who.id)
          throw invalid("the cookie is of another person");
      }
      tokens.set(found.who, found.token);
      return found.who;
    },
    async session(request) {
      const said = (id: string | null, cookies?: string) =>
        Response.json(
          { person: id },
          {
            headers: {
              "Cache-Control": "no-store",
              ...(cookies !== undefined && { "Set-Cookie": cookies }),
            },
          },
        );
      try {
        ownPage(request);
        switch (request.method) {
          case "GET":
            return said(await holder(request));
          case "POST": {
            // The token of this call alone: the cookie it replaces may be another's.
            const { who, token, made } = await verify(bearer(request), "app");
            const left = Math.min(COOKIE_SECONDS, COOKIE_SECONDS - age(made));
            return said(who.id, setCookie(token, Math.max(1, left)));
          }
          case "DELETE": {
            // A tab left from before may not drop the cookie of who came after.
            const known = header(request, KNOWN);
            const now =
              known === undefined
                ? null
                : await holder(request).catch(() => null);
            return now === null || encodeURIComponent(now) === known
              ? said(null, setCookie("", 0))
              : said(now);
          }
          default:
            return Response.json(
              { error: "invalid_request", message: "Use GET, POST or DELETE." },
              { status: 405, headers: { "Cache-Control": "no-store" } },
            );
        }
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        // Whoever the cookie is no longer good for is nobody here.
        return request.method === "GET" && error.status === 401
          ? said(null)
          : error.response();
      }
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

/** Metrics Book refused a call of the app's server. `code` is stable, as its API names it. */
class StackRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Thrown when Metrics Book refuses a read. */
export class ReadRefused extends StackRefused {
  override readonly name = "ReadRefused";
}

/** Thrown when Metrics Book refuses to set or end work, or to say who holds a permission. */
export class WorkRefused extends StackRefused {
  override readonly name = "WorkRefused";
}

/** How long one call to Metrics Book may take. */
const CALL_MS = 30_000;

/** One call with the key of the app's service account, and its answer. */
async function callStack<Answer>(
  Refusal: new (status: number, code: string, message: string) => StackRefused,
  address: string,
  key: string,
  {
    method,
    body,
    headers,
  }: { method: string; body?: unknown; headers?: Record<string, string> },
): Promise<Answer> {
  const response = await fetch(address, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined && { "content-type": "application/json" }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    // Neither the key nor a person's token follows anywhere else.
    redirect: "error",
    signal: AbortSignal.timeout(CALL_MS),
  });
  const answer = (await response.json().catch(() => null)) as
    (Answer & { error?: unknown; message?: unknown }) | null;
  if (!response.ok || answer === null)
    throw new Refusal(
      response.status,
      typeof answer?.error === "string" ? answer.error : "unknown",
      typeof answer?.message === "string"
        ? answer.message
        : `Metrics Book answered ${String(response.status)}.`,
    );
  return answer;
}

export type Reader = {
  read(name: string, ask?: ReadAsk): Promise<ReadAnswer>;
};

/**
 * The reads apps/<app>.yml declares, asked by the app's server. `for(person)`
 * answers with that person's rows and masks: use it for anything done for them.
 * `read` alone answers as the app's service account, for work no person waits
 * for. A person's numbers can be asked while their token lives, a minute: one who
 * came with the cookie of `mb.session` may be past that, and is then refused as
 * `app_token_refused`. Ask for numbers in a call of `mb.fetch`.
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
  const ask = (token: string | undefined, name: string, what: ReadAsk = {}) =>
    callStack<ReadAnswer>(ReadRefused, address(name), key, {
      method: "POST",
      body: what,
      ...(token !== undefined && { headers: { "metrics-book-person": token } }),
    });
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
          const answer = await ask(token, name, what).catch(
            (error: unknown) => {
              if (
                !(error instanceof ReadRefused) ||
                error.code !== "app_token_refused"
              )
                throw error;
              throw new ReadRefused(
                error.status,
                error.code,
                "Metrics Book reads a person's numbers with a token of the last minute, and this one is older. The cookie of mb.session often is. Let the page ask with mb.fetch, which sends a new token, and read at once.",
              );
            },
          );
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

/**
 * One value of a feed's row. A decimal is text such as "12.50", since a number
 * already lost digits. A `Date` is a timestamp; a day is "2026-12-23".
 */
export type FeedValue = string | number | boolean | Date | null;

/** One row of a feed, with the number of its last change. */
export type FeedChange = {
  /**
   * The app's own change number: a whole number above 0 that no other row of
   * the feed has now, and that grows with every change of any row.
   */
  change: number;
  /** Each column the app's file declares, null where it has no value. */
  row: Readonly<Record<string, FeedValue>>;
  /** The row is gone: `row` needs its key alone. */
  deleted?: boolean;
};

/** What the warehouse asks for: the rows changed after this number, in order. */
export type FeedAsk = {
  /** 0 for the whole table. */
  after: number;
  /** At most this many. */
  limit: number;
};

const sha256 = async (text: string) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );

/** Whether two texts are one, in the same time wherever they differ. */
async function sameText(one: string, other: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(one), sha256(other)]);
  // Digests, so their length says nothing of the texts'.
  return left.reduce((found, byte, at) => found | (byte ^ right[at]!), 0) === 0;
}

/** The number an `after` of ours holds; nothing for any other text. */
function changeNumber(after: string | null): number | undefined {
  if (after === null) return 0;
  const number = /^(?:0|[1-9]\d{0,15})$/u.test(after) ? Number(after) : NaN;
  return Number.isSafeInteger(number) ? number : undefined;
}

/** A row as it is sent. What no feed can hold is said here, by its column. */
function feedRow({ row, deleted }: FeedChange): Record<string, unknown> {
  for (const [column, value] of Object.entries<unknown>(row)) {
    if (value === undefined)
      throw new Error(`Feed column ${column} has no value: send null`);
    if (typeof value === "number" && !Number.isSafeInteger(value))
      throw new Error(
        `Feed column ${column} is not a whole number: send a decimal as text, such as "12.50"`,
      );
  }
  return deleted === true ? { ...row, _deleted: true } : { ...row };
}

/**
 * A table the app gives to the warehouse, as `feeds` in apps/<name>.yml declares
 * it. The function it returns answers a whole request: it lets in only who sends
 * the token, asks for the rows that changed and says where the next call goes on.
 *
 * `changes` gives the rows whose change number is above `after`, lowest first,
 * at most `limit`, deleted ones too. A lower number may never be saved after a
 * higher one was read, or that row is missed until the next whole table: take
 * the number from one counter row, in the transaction that changes the row. A
 * database sequence does not wait for a transaction that is still open.
 */
export function feed({
  token,
  limit = 1000,
}: {
  /**
   * The value of SOURCES__<APP>__TOKEN in the project, from the server's
   * environment. Without one every call is refused.
   */
  token: string | undefined;
  /** The rows of one page, which may hold 5 MiB. */
  limit?: number;
}): (
  request: Request,
  changes: (
    ask: FeedAsk,
  ) => readonly FeedChange[] | Promise<readonly FeedChange[]>,
) => Promise<Response> {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error("limit must be a whole number above 0");
  const json = (status: number, body: unknown) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  return async (request, changes) => {
    const sent = /^Bearer (\S+)$/iu.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (!token || sent === undefined || !(await sameText(sent, token)))
      return json(401, {
        error: "invalid_token",
        message: token
          ? "The token was refused."
          : "This feed has no token set, so nobody may read it.",
      });
    if (request.method !== "GET")
      return json(405, {
        error: "invalid_request",
        message: "Ask a feed with GET.",
      });
    const after = changeNumber(new URL(request.url).searchParams.get("after"));
    if (after === undefined)
      return json(400, {
        error: "invalid_request",
        message: "after is not one this feed gave.",
      });
    const found = await changes({ after, limit });
    let last = after;
    const rows = found.slice(0, limit).map((each) => {
      // Two rows of one number could fall on two pages, and the second be lost.
      if (!Number.isSafeInteger(each.change) || each.change <= last)
        throw new Error(
          `The changes of a feed come in order, each with a number of its own above ${String(last)}`,
        );
      last = each.change;
      return feedRow(each);
    });
    return json(200, {
      contract: CONTRACT,
      rows,
      after: String(last),
      more: found.length >= limit,
    });
  };
}

/** What waits, and for whom. */
export type Work = {
  /** Up to 50 people by id, or everyone who holds a permission of the app. */
  for:
    | { people: readonly string[] }
    | {
        permission: string;
        /** Only those whose assigned values hold one of these, by a name under `attributes`. */
        where?: Readonly<Record<string, readonly string[]>>;
      };
  /** Plain text of one line, at most 140 characters, without a web address (:// or www.). */
  title: string;
  /** A name under `opens` in the app's file, and the key when its path has one. */
  open: { name: string; key?: string };
  /** YYYY-MM-DD. */
  due?: string;
};

/** Who holds a permission of the app. Never an address: work names the id. */
export type PeopleAnswer = {
  people: readonly {
    id: string;
    /** "Unnamed person" for one without a name of their own. */
    name: string;
    /** All they hold in this app. */
    permissions: readonly string[];
  }[];
  /** False when more people have access to Metrics Book than were looked at. */
  complete: boolean;
};

/**
 * What waits for the app's people, by the names under `work` in apps/<app>.yml,
 * and who it can be given to. Metrics Book works out who sees a piece when they
 * look, so end it with `done` as soon as nobody has to act on it.
 */
export function work({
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
}): {
  /** Says that something waits. The same key again updates it. */
  set(work: string, key: string, what: Work): Promise<void>;
  /** Ends it. One that does not wait answers the same, so it can be repeated. */
  done(work: string, key: string): Promise<void>;
  /** Who holds this permission of the app. */
  people(permission: string): Promise<PeopleAnswer>;
} {
  const base = `${exactOrigin("stack", stack)}/api/v1/apps/${encodeURIComponent(app)}`;
  const address = (...names: string[]) => {
    // fetch takes these out of an address, which would then name something else.
    if (names.some((name) => ["", ".", ".."].includes(name)))
      throw new Error("A piece of work needs a name and a key, not . or ..");
    return [base, "work", ...names.map(encodeURIComponent)].join("/");
  };
  return {
    async set(name, piece, what) {
      await callStack(WorkRefused, address(name, piece), key, {
        method: "PUT",
        body: what,
      });
    },
    async done(name, piece) {
      await callStack(WorkRefused, address(name, piece), key, {
        method: "DELETE",
      });
    },
    people: (permission) =>
      callStack<PeopleAnswer>(
        WorkRefused,
        `${base}/people?permission=${encodeURIComponent(permission)}`,
        key,
        { method: "GET" },
      ),
  };
}

/** The longest body Metrics Book sends to an operation. */
const MAX_OPERATION_BYTES = 32 * 1024;
/** How far the time a call was signed may be from this server's. */
const SIGNED_SECONDS = 5 * 60;
// Metrics Book sends one; a few leave room to change a key. Each is hashed, so a
// header of thousands is refused unread.
const MAX_SIGNATURES = 5;

/** One action a person confirmed in Metrics Book, as it is signed for the app. */
export type OperationCall = {
  /** The send's id. It is acted on once. */
  id: string;
  /** Who pressed, with the assigned values the app's file lists. */
  person: {
    id: string;
    attributes: Readonly<Record<string, readonly string[]>>;
    /** A visitor of an open demo, as `person.guest` of a token. */
    guest?: true;
  };
  /** The key of what the action is for, such as an order's number. */
  key: string;
  /** What the person confirmed. Check them as any input. */
  fields: Readonly<Record<string, unknown>>;
};

/**
 * What an operation answers: 2xx, the default, is done, and 4xx is a refusal.
 * To Metrics Book anything else, a thrown error too, means nobody can tell.
 */
export type OperationAnswer = { status?: number; body?: unknown };

/**
 * Where the ids of the calls carried out are kept. `once` runs `change` in one
 * transaction that also records `id` and the answer. For an id already recorded
 * it returns that answer and runs nothing. A change that throws records nothing.
 */
export type OperationStore<
  Tx,
  Out extends OperationAnswer | Promise<OperationAnswer> = OperationAnswer,
> = { once(id: string, change: (tx: Tx) => Out): Out };

function hmacKey(key: string): Promise<CryptoKey> {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/u.exec(key)?.[1];
  if (encoded === undefined)
    throw new Error(
      "key must be whsec_ and base64, as CONNECTION__<APP>__SIGNING_KEY has it",
    );
  return crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(encoded), (letter) => letter.charCodeAt(0)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The call in a signed body, or nothing where it says anything else than asked. */
function signedCall(
  body: string,
  claims: Readonly<Record<string, string>>,
): OperationCall | undefined {
  let sent: unknown;
  try {
    sent = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!object(sent)) return undefined;
  if (Object.entries(claims).some(([name, value]) => sent[name] !== value))
    return undefined;
  const { person, key, fields } = sent;
  if (!object(person) || !object(fields)) return undefined;
  const { id, attributes, guest } = person;
  if (typeof id !== "string" || id === "") return undefined;
  // As in a token: a guest's id and the word for it go together, or neither is there.
  if (id.startsWith(`${GUEST}:`) !== (guest === true)) return undefined;
  if (!object(attributes) || !Object.values(attributes).every(texts))
    return undefined;
  if (typeof key !== "string" || key === "") return undefined;
  return {
    id: claims.id!,
    person: {
      id,
      attributes: attributes as Record<string, string[]>,
      ...(guest === true && { guest }),
    },
    key,
    fields,
  };
}

/**
 * The operations of one app, which the project's actions call. Make it once,
 * when the server starts. What it returns answers a whole request: it lets in
 * only what Metrics Book signed for this stack, app, operation and permission
 * in the last five minutes, and hands it to `change` once per send.
 *
 * The person was checked by Metrics Book when they pressed. Check the state of
 * the object in `change`, and any limit by row that is the app's to keep.
 */
export function operations<
  Tx,
  Out extends OperationAnswer | Promise<OperationAnswer>,
>({
  key,
  stack,
  origin,
  store,
  guests = false,
}: {
  /**
   * The value of CONNECTION__<APP>__SIGNING_KEY in the project, from the
   * server's environment. Without one every call is refused.
   */
  key: string | undefined;
  /** Your Metrics Book: `https://metrics.example.com`. */
  stack: string;
  /** This app's own origin, as `origin` in apps/<name>.yml or APP_ORIGINS has it. */
  origin: string;
  store: OperationStore<Tx, Out>;
  /**
   * Also takes what the visitors of an open demo confirmed, as `guests` of
   * `metricsBook` lets them in. Without it their calls are refused.
   */
  guests?: boolean;
}): (
  request: Request,
  operation: { name: string; permission: string },
  change: (call: OperationCall, tx: Tx) => Out,
) => Promise<Response> {
  exactOrigin("stack", stack);
  exactOrigin("origin", origin);
  const secret = key ? hmacKey(key) : undefined;
  const headers = { "Cache-Control": "no-store" };
  // Fixed words: a refusal repeats nothing that was sent.
  const refuse = (status: number, message: string) =>
    Response.json(
      {
        error: status === 401 ? "invalid_signature" : "invalid_request",
        message,
      },
      { status, headers },
    );
  const unsigned = () =>
    refuse(401, "The call is not signed by Metrics Book for now.");
  return async (request, { name, permission }, change) => {
    if (request.method !== "POST")
      return refuse(405, "Call an operation with POST.");
    const id = request.headers.get("webhook-id");
    const at = request.headers.get("webhook-timestamp");
    const signatures = request.headers.get("webhook-signature");
    if (
      secret === undefined ||
      !id ||
      !signatures ||
      signatures.split(" ", MAX_SIGNATURES + 1).length > MAX_SIGNATURES ||
      at === null ||
      !/^\d{1,12}$/u.test(at) ||
      Math.abs(Date.now() / 1000 - Number(at)) > SIGNED_SECONDS
    )
      return unsigned();
    const body = await boundedBody(request, MAX_OPERATION_BYTES);
    if (body === undefined) return refuse(413, "The request is too large.");
    const signature = await crypto.subtle.sign(
      "HMAC",
      await secret,
      new TextEncoder().encode(`${id}.${at}.${body}`),
    );
    const expected = `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
    // Each one, whichever matches: the time says nothing of where.
    const matches = await Promise.all(
      signatures.split(" ").map((each) => sameText(each, expected)),
    );
    if (!matches.includes(true)) return unsigned();
    const call = signedCall(body, {
      contract: CONTRACT,
      stack,
      origin,
      operation: name,
      permission,
      id,
    });
    if (call === undefined)
      return refuse(400, "This is not a call of this operation.");
    if (call.person.guest && !guests)
      return refuse(400, "This app takes no guests.");
    const answer = await store.once(call.id, (tx) => change(call, tx));
    const init = { status: answer.status ?? 200, headers };
    return answer.body === undefined
      ? new Response(null, init)
      : Response.json(answer.body, init);
  };
}
