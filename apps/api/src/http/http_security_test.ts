import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomInt } from "node:crypto";
import { request } from "node:http";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { accessWith } from "../../test/access.js";
import { roleUrl } from "../../test/database.js";
import {
  app,
  BASE,
  connect,
  consentPageFor,
  formPostHeaders,
  freshAddress,
  mcp,
  migrator,
  register,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { createApp, MAX_BODY_BYTES } from "../app.js";
import { createAuth } from "../auth/auth.js";
import { CONSENT_PAGE_HEADERS } from "../auth/consent-page.js";
import { SIGN_IN_PAGE_HEADERS } from "../auth/sign-in-page.js";
import { logger } from "../../test/log-sink.js";
import { createLogger } from "../log.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { ORIGIN_EXEMPT_PATHS } from "./origin-check.js";
import { databaseRateLimitStorage } from "./rate-limit-storage.js";
import {
  CONTENT_SECURITY_POLICY,
  securityHeaders,
} from "./security-headers.js";

const FOREIGN = "http://evil.example";
const TOKEN = "/api/auth/oauth2/token";
const DEVICE_CODE = "/api/auth/device/code";
const FORM = "application/x-www-form-urlencoded";
/** A documentation network of this run's own: 2001:db8:<this>::/48. */
const NETWORK = randomInt(0x1000, 0xffff).toString(16);

afterAll(async () => {
  // Better Auth keys an IPv6 address by its /64, written out in full.
  await migrator.query("delete from rate_limit where key like $1", [
    `2001:0db8:${NETWORK}:%`,
  ]);
});

/** The error code of a JSON refusal. */
async function errorOf(response: Response): Promise<unknown> {
  return Reflect.get(Object(await response.json()), "error");
}

/** What a browser enforces: every policy of the header, ours first. */
function expectBrowserHeaders(response: Response, label: string) {
  const policies = (response.headers.get("content-security-policy") ?? "")
    .split(",")
    .map((each) => each.trim());
  expect(policies[0], label).toBe(CONTENT_SECURITY_POLICY);
  const directives = policies[0]?.split(";").map((each) => each.trim()) ?? [];
  expect(response.headers.get("x-frame-options"), label).toBe("DENY");
  expect(response.headers.get("x-content-type-options"), label).toBe("nosniff");
  expect(
    [
      "strict-origin-when-cross-origin",
      "strict-origin",
      "same-origin",
      "no-referrer",
    ],
    label,
  ).toContain(response.headers.get("referrer-policy"));
  return directives;
}

/** A route's pattern as a path a client could send. */
function samplePath(pattern: string): string {
  return pattern.replace(/:[^/]+/g, "sample").replace(/\*/g, "sample");
}

describe("the browser's headers", () => {
  it("are on every route in the route table, whoever asks", async () => {
    const routes = app.routes.filter(
      (route) => !(route.method === "ALL" && route.path === "/*"),
    );
    expect(routes.length).toBeGreaterThan(10);
    for (const route of routes) {
      const method = route.method === "ALL" ? "GET" : route.method;
      const asked = `${method} ${route.path}`;
      expectBrowserHeaders(
        await send(samplePath(route.path), { method }),
        asked,
      );
      // Refused for its origin, or past the gate, the answer carries them too.
      expectBrowserHeaders(
        await send(samplePath(route.path), {
          method,
          headers: { origin: FOREIGN, authorization: "Bearer junk" },
        }),
        `${asked} with a junk token`,
      );
    }
  });

  it("are the strict ones for the SPA on a route that sets none", async () => {
    const response = await send("/health");
    expect(response.status).toBe(200);
    expect(expectBrowserHeaders(response, "/health")).toEqual(
      expect.arrayContaining([
        "default-src 'self'",
        "script-src 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
      ]),
    );
    expect(response.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );
  });

  it("are on a 404, a 401, a 403, a 413 and a 414", async () => {
    const { cookie } = await signIn();
    const answers = {
      "a 404": await send("/api/auth/no-such-route"),
      "a 404 for a person": await send("/api/v1/nothing", {
        headers: { cookie },
      }),
      "a 401": await send("/api/v1/admin/connections"),
      "a 403": await send("/api/v1/admin/connections", {
        method: "POST",
        headers: { origin: FOREIGN },
      }),
      "a 413": await send(TOKEN, {
        method: "POST",
        headers: { "content-type": FORM },
        body: "x".repeat(MAX_BODY_BYTES + 1),
      }),
      "a 414": await send(`/health?${"q".repeat(3000)}`),
    };
    const statuses = Object.fromEntries(
      Object.entries(answers).map(([label, answer]) => [label, answer.status]),
    );
    expect(statuses).toEqual({
      "a 404": 404,
      "a 404 for a person": 404,
      "a 401": 401,
      "a 403": 403,
      "a 413": 413,
      "a 414": 414,
    });
    for (const [label, answer] of Object.entries(answers))
      expectBrowserHeaders(answer, label);
  });

  it("cannot be relaxed by a route, and reach a response that threw or whose headers are fixed", async () => {
    const relaxing = new Hono();
    relaxing.use(securityHeaders());
    relaxing.get("/framed", (c) =>
      c.text("x", 200, {
        "X-Frame-Options": "SAMEORIGIN",
        "X-Content-Type-Options": "sniff",
        "Content-Security-Policy":
          "default-src 'none'; frame-ancestors https://reports.example; frame-ancestors 'self'",
      }),
    );
    relaxing.get("/comma", (c) =>
      c.text("x", 200, {
        "Content-Security-Policy": "default-src 'none', frame-ancestors *",
      }),
    );
    relaxing.get("/two", (c) => {
      c.header("Content-Security-Policy", "default-src 'none'");
      c.header(
        "Content-Security-Policy",
        "frame-ancestors https://evil.example",
        {
          append: true,
        },
      );
      return c.text("x");
    });
    relaxing.get("/lax", (c) =>
      c.text("x", 200, {
        "Content-Security-Policy": "script-src * 'unsafe-inline' 'unsafe-eval'",
      }),
    );
    relaxing.get("/threw", () => {
      throw new Error("a route broke");
    });
    relaxing.get("/moved", () => Response.redirect("https://example.com", 302));

    // A browser enforces every policy a response carries, comma-separated or
    // in more headers, so a route's own can only add to ours, which comes first.
    for (const path of ["/framed", "/comma", "/two", "/lax"]) {
      const response = await relaxing.request(path);
      const policies = (response.headers.get("content-security-policy") ?? "")
        .split(",")
        .map((each) => each.trim());
      expect(policies[0], path).toBe(CONTENT_SECURITY_POLICY);
      expect(policies.length, path).toBeGreaterThan(1);
      expect(response.headers.get("x-frame-options"), path).toBe("DENY");
      expect(response.headers.get("x-content-type-options"), path).toBe(
        "nosniff",
      );
    }
    // The SPA's script rule is still there beside a route's wide-open one.
    const lax = await relaxing.request("/lax");
    expect(lax.headers.get("content-security-policy")).toContain(
      "script-src 'self'; ",
    );

    const threw = await relaxing.request("/threw");
    expect(threw.status).toBe(500);
    expectBrowserHeaders(threw, "a route that threw");
    const moved = await relaxing.request("/moved");
    expect(moved.status).toBe(302);
    expectBrowserHeaders(moved, "a redirect");
  });

  it("keeps a route's Referrer-Policy only where it is as strict as ours", async () => {
    const referring = new Hono();
    referring.use(securityHeaders());
    const kept = [
      "no-referrer",
      "Same-Origin",
      "strict-origin",
      "strict-origin-when-cross-origin",
    ];
    // Wider than ours, a list (the browser takes the last it knows), or empty.
    const replaced = [
      "unsafe-url",
      "no-referrer-when-downgrade",
      "origin",
      "origin-when-cross-origin",
      "no-referrer, unsafe-url",
      "",
    ];
    for (const own of [...kept, ...replaced])
      referring.get(`/${encodeURIComponent(own)}`, (c) =>
        c.text("x", 200, { "Referrer-Policy": own }),
      );
    referring.get("/none", (c) => c.text("x"));
    for (const own of kept) {
      const response = await referring.request(`/${encodeURIComponent(own)}`);
      expect(response.headers.get("referrer-policy"), own).toBe(own);
    }
    for (const own of replaced) {
      const response = await referring.request(`/${encodeURIComponent(own)}`);
      expect(response.headers.get("referrer-policy"), own).toBe(
        "strict-origin-when-cross-origin",
      );
    }
    expect(
      (await referring.request("/none")).headers.get("referrer-policy"),
    ).toBe("strict-origin-when-cross-origin");
  });
});

describe("the origin check", () => {
  it("lists exactly the token and device endpoints as exempt", () => {
    expect(ORIGIN_EXEMPT_PATHS).toEqual([
      "/api/auth/oauth2/token",
      "/api/auth/device/code",
    ]);
  });

  it("refuses a cross-origin POST that carries a session cookie", async () => {
    const { cookie } = await signIn();
    const response = await send("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie, origin: FOREIGN, "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("origin_refused");
    // The same request from the site's own page is the person signing out.
    const own = await send("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: "{}",
    });
    expect(own.status).toBe(200);
  });

  it("refuses a foreign Origin on every state-changing method, with a bearer token too", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await send("/api/v1/anything", {
        method,
        headers: { origin: FOREIGN, authorization: "Bearer junk" },
      });
      expect(response.status, method).toBe(403);
      expect(await errorOf(response), method).toBe("origin_refused");
      // Our own origin gets past the check, to the route (which has none).
      const own = await send("/api/v1/anything", {
        method,
        headers: { origin: BASE, authorization: "Bearer junk" },
      });
      expect(own.status, method).toBe(404);
    }
  });

  it("compares the origin as a parsed one: scheme, host and port, nothing more", async () => {
    const lookalikes = [
      "null",
      "",
      "https://localhost:3000",
      "http://localhost:3001",
      "http://localhost",
      "http://localhost:3000.evil.example",
      "http://localhost:3000@evil.example",
      "http://evil.example/http://localhost:3000",
      "http://localhost:3000/",
      "http://localhost:3000/path",
      "http://localhost:3000?x=1",
      "http://user@localhost:3000",
      "http://localhost:3000, http://evil.example",
      "http://evil.example, http://localhost:3000",
      "localhost:3000",
    ];
    for (const origin of lookalikes) {
      const response = await send("/api/v1/anything", {
        method: "POST",
        headers: { origin, authorization: "Bearer junk" },
      });
      expect(response.status, origin).toBe(403);
      expect(await errorOf(response), origin).toBe("origin_refused");
    }
    // The same origin written another way is the same origin.
    const written = await send("/api/v1/anything", {
      method: "POST",
      headers: {
        origin: "HTTP://LOCALHOST:3000",
        authorization: "Bearer junk",
      },
    });
    expect(written.status).toBe(404);
  });

  it("refuses a missing Origin when the request carries the session cookie, and lets a bearer token or an API key without one pass", async () => {
    const { cookie } = await signIn();
    const withCookie = await send("/api/v1/anything", {
      method: "POST",
      headers: { cookie },
    });
    expect(withCookie.status).toBe(403);
    expect(await errorOf(withCookie)).toBe("origin_refused");
    // A cookie beside a token is still a cookie.
    const both = await send("/api/v1/anything", {
      method: "DELETE",
      headers: { cookie, authorization: "Bearer junk" },
    });
    expect(both.status).toBe(403);

    for (const authorization of ["Bearer junk", "Bearer mb_sk_junk"]) {
      const machine = await send("/api/v1/anything", {
        method: "POST",
        headers: { authorization },
      });
      expect(machine.status, authorization).toBe(404);
    }
    // Other cookies are not the session.
    const other = await send("/api/v1/anything", {
      method: "POST",
      headers: { cookie: "theme=dark", authorization: "Bearer junk" },
    });
    expect(other.status).toBe(404);
  });

  it("does not ask a GET for an origin", async () => {
    const { cookie } = await signIn();
    const response = await send("/health", {
      headers: { origin: FOREIGN, cookie },
    });
    expect(response.status).toBe(200);
  });

  it("checks every method but GET, HEAD and OPTIONS, an unlisted one too", async () => {
    const { cookie } = await signIn();
    for (const method of ["PROPFIND", "PURGE", "MKCOL", "LINK"]) {
      const foreign = await send("/api/v1/anything", {
        method,
        headers: { origin: FOREIGN, cookie },
      });
      expect(foreign.status, method).toBe(403);
      expect(await errorOf(foreign), method).toBe("origin_refused");
      const bare = await send("/api/v1/anything", {
        method,
        headers: { cookie },
      });
      expect(bare.status, method).toBe(403);
    }
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const response = await send("/health", {
        method,
        headers: { origin: FOREIGN, cookie },
      });
      expect(response.status, method).not.toBe(403);
    }
  });

  it("refuses a form-post callback from a provider's origin, which has none of ours", async () => {
    // A provider that answers with a form POST names its own origin, or null.
    // The callback route accepts GET; a POST from elsewhere is refused here.
    for (const origin of ["https://appleid.apple.com", "null"]) {
      const response = await send("/api/auth/callback/apple", {
        method: "POST",
        headers: { origin, "content-type": FORM },
        body: "code=x&state=y",
      });
      expect(response.status, origin).toBe(403);
      expect(await errorOf(response), origin).toBe("origin_refused");
    }
  });

  it("lets the MCP connector be called with a bearer token and no Origin, and refuses a foreign one", async () => {
    const { accessToken } = await connect();
    const machine = await mcp(accessToken);
    expect(machine.status).toBe(200);
    const foreign = await mcp(accessToken, { headers: { origin: FOREIGN } });
    expect(foreign.status).toBe(403);
    const own = await mcp(accessToken, { headers: { origin: BASE } });
    expect(own.status).toBe(200);
  });

  it("lets the token and device endpoints be called with no Origin, with or without a cookie, and with their own", async () => {
    const { cookie } = await signIn();
    for (const [path, body, type] of [
      [TOKEN, "grant_type=authorization_code&code=junk", FORM],
      [DEVICE_CODE, JSON.stringify({ client_id: "junk" }), "application/json"],
    ] as const) {
      for (const headers of [{}, { cookie }, { origin: BASE }] as const) {
        const response = await send(path, {
          method: "POST",
          headers: { "content-type": type, ...headers },
          body,
        });
        expect(
          await errorOf(response),
          `${path} ${JSON.stringify(Object.keys(headers))}`,
        ).not.toBe("origin_refused");
      }
    }
  });

  it("still refuses a foreign Origin at the token and device endpoints, null included", async () => {
    const { cookie } = await signIn();
    for (const path of ORIGIN_EXEMPT_PATHS)
      for (const origin of [FOREIGN, "null", "", "https://localhost:3000"])
        for (const headers of [{}, { cookie }, { authorization: "Bearer x" }]) {
          const response = await send(path, {
            method: "POST",
            headers: { "content-type": FORM, origin, ...headers },
            body: "grant_type=authorization_code&code=junk",
          });
          const label = `${path} ${origin} ${JSON.stringify(Object.keys(headers))}`;
          expect(response.status, label).toBe(403);
          expect(await errorOf(response), label).toBe("origin_refused");
        }
  });

  it("exempts those two paths exactly: no prefix, suffix, case, encoding or slash variant", async () => {
    const { cookie } = await signIn();
    const variants = [
      `${TOKEN}/`,
      `${TOKEN}/x`,
      `${TOKEN}s`,
      "/api/auth/oauth2/%74oken",
      TOKEN.toUpperCase(),
      `/${TOKEN}`,
      `${DEVICE_CODE}/`,
      `${DEVICE_CODE}/x`,
      "/api/auth/oauth2/register",
      "/api/auth/device/approve",
      "/api/auth/device",
      "/device",
      "/consent",
      "/sign-in",
    ];
    for (const path of variants) {
      const response = await app.request(
        `${BASE}${path}`,
        { method: "POST", headers: { cookie } },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
      expect(response.status, path).toBe(403);
      expect(await errorOf(response), path).toBe("origin_refused");
    }
  });
});

describe("the body limit", () => {
  const post = (
    path: string,
    body: RequestInit["body"],
    headers: Record<string, string> = {},
  ) =>
    send(path, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", ...headers },
      body,
    });

  it("refuses 1 MiB + 1 byte with 413 and a JSON code, and lets 1 MiB through", async () => {
    const refused = await post(TOKEN, "x".repeat(MAX_BODY_BYTES + 1));
    expect(refused.status).toBe(413);
    expect(await errorOf(refused)).toBe("body_too_large");
    expect(refused.headers.get("connection")).toBe("close");
    expect((await post(TOKEN, "x".repeat(MAX_BODY_BYTES))).status).not.toBe(
      413,
    );
  });

  it("refuses a Content-Length over the limit without reading the body", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const request = new Request(`${BASE}${TOKEN}`, {
      method: "POST",
      headers: { "content-length": String(MAX_BODY_BYTES + 1) },
      body,
      duplex: "half",
    });
    const refused = await app.request(request);
    expect(refused.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(2);
  });

  it("refuses a body with no Content-Length once it passes 1 MiB, while it streams in", async () => {
    const chunk = 64 * 1024;
    let pulled = 0;
    // Never ends: only a limit that stops reading can answer.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1024) controller.close();
        else controller.enqueue(new Uint8Array(chunk));
      },
    });
    const request = new Request(`${BASE}${TOKEN}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: endless,
      duplex: "half",
    });
    expect(request.headers.get("content-length")).toBeNull();
    const refused = await app.request(request);
    expect(refused.status).toBe(413);
    expect(await errorOf(refused)).toBe("body_too_large");
    // The 1 MiB it allowed, the chunk that crossed it, and the stream's read-ahead.
    expect(pulled).toBeLessThanOrEqual(MAX_BODY_BYTES / chunk + 3);
  });

  it("refuses a body whose Content-Length understates it", async () => {
    const request = new Request(`${BASE}${TOKEN}`, {
      method: "POST",
      headers: { "content-length": "10", "content-type": FORM },
      body: "x".repeat(MAX_BODY_BYTES + 1),
    });
    // Without this the test would prove nothing.
    expect(request.headers.get("content-length")).toBe("10");
    const refused = await app.request(request);
    expect(refused.status).toBe(413);
    expect(await errorOf(refused)).toBe("body_too_large");
  });

  it("refuses a chunked body over 1 MiB on a real connection", async () => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    try {
      await new Promise((listening) => server.once("listening", listening));
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("expected a TCP address");
      const answer = await new Promise<{ status?: number; body: string }>(
        (resolve, reject) => {
          const sent = request(
            {
              host: "127.0.0.1",
              port: address.port,
              path: TOKEN,
              method: "POST",
              headers: {
                "transfer-encoding": "chunked",
                "content-type": "application/octet-stream",
              },
            },
            (response) => {
              let body = "";
              response.on("data", (data: Buffer) => (body += data.toString()));
              response.on("end", () => {
                sent.destroy();
                resolve({ status: response.statusCode, body });
              });
            },
          );
          sent.on("error", reject);
          // One byte over, and no end to the body: the api answers at that
          // byte, with nothing left unread to turn its close into a reset.
          sent.write(Buffer.alloc(MAX_BODY_BYTES));
          sent.write(Buffer.alloc(1));
        },
      );
      expect(answer.status).toBe(413);
      expect(JSON.parse(answer.body)).toMatchObject({
        error: "body_too_large",
      });
    } finally {
      server.close();
      if ("closeAllConnections" in server) server.closeAllConnections();
    }
  });
});

describe("the rate limits", () => {
  /** The statuses of repeated requests until the first 429, and that response. */
  async function untilLimited(
    ask: () => Response | Promise<Response>,
    most: number,
  ): Promise<{ statuses: number[]; limited: Response | undefined }> {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < most; attempt += 1) {
      const response = await ask();
      statuses.push(response.status);
      if (response.status === 429) return { statuses, limited: response };
    }
    return { statuses, limited: undefined };
  }

  async function expectRetryAfter(limited: Response | undefined, most: number) {
    if (limited === undefined) throw new Error("expected a 429");
    const wait = limited.headers.get("retry-after") ?? "";
    expect(wait).toMatch(/^\d+$/);
    expect(Number(wait)).toBeGreaterThanOrEqual(1);
    expect(Number(wait)).toBeLessThanOrEqual(most);
    expect(limited.headers.get("x-retry-after")).toBeNull();
    expect(await limited.json()).toEqual({
      error: "rate_limited",
      message: `Too many requests. Retry after ${wait} s.`,
      retry_after: Number(wait),
    });
    expectBrowserHeaders(limited, "a 429");
  }

  const signInFrom = (address: string) =>
    send(
      "/sign-in",
      {
        method: "POST",
        headers: { origin: BASE, "content-type": FORM },
        body: new URLSearchParams({ provider: "github" }).toString(),
      },
      address,
    );

  it("stop a sign-in from one address after 3 in 10 s, with Retry-After", async () => {
    const address = freshAddress();
    const { statuses, limited } = await untilLimited(
      () => signInFrom(address),
      6,
    );
    expect(statuses.slice(0, 3)).not.toContain(429);
    expect(statuses).toHaveLength(4);
    await expectRetryAfter(limited, 10);
    // Counted for that address alone, and in Postgres.
    expect((await signInFrom(freshAddress())).status).not.toBe(429);
    const { rows } = await migrator.query<{ count: number }>(
      "select count from rate_limit where key = $1",
      [`${address}|/sign-in/social`],
    );
    expect(rows).toEqual([{ count: 3 }]);
  });

  it("count an IPv6 address by its /64, so another address of the network shares the count", async () => {
    const first = `2001:db8:${NETWORK}:1::1`;
    const sibling = `2001:db8:${NETWORK}:1:0:0:0:ffff`;
    const elsewhere = `2001:db8:${NETWORK}:2::1`;
    for (let count = 0; count < 3; count += 1)
      expect((await signInFrom(first)).status).not.toBe(429);
    expect((await signInFrom(sibling)).status).toBe(429);
    expect((await signInFrom(elsewhere)).status).not.toBe(429);
  });

  it("stop device code requests after 5 in a minute, with Retry-After", async () => {
    const address = freshAddress();
    const { statuses, limited } = await untilLimited(
      () =>
        send(
          DEVICE_CODE,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_id: "junk" }),
          },
          address,
        ),
      8,
    );
    expect(statuses).toHaveLength(6);
    await expectRetryAfter(limited, 60);
  });

  it("stop token requests from one address, with Retry-After", async () => {
    const address = freshAddress();
    const { limited } = await untilLimited(
      () =>
        send(
          TOKEN,
          {
            method: "POST",
            headers: { "content-type": FORM },
            body: "grant_type=authorization_code&code=junk",
          },
          address,
        ),
      30,
    );
    await expectRetryAfter(limited, 60);
  });
});

/** An api over its own pools: one that checks tokens, one that counts rate limits. */
function apiWithPools(lines: string[] = []) {
  const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
  // A statement that waits on a lock is cancelled after 300 ms.
  const counting = deadlinedPool(roleUrl("api_rw"), 300, 1000);
  const tokens = deadlinedPool(roleUrl("api_rw"));
  const logger = createLogger("error", (line) => lines.push(line));
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: tokens,
    rateLimitPool: counting,
    baseUrl: new URL(BASE),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: false,
    trustedProxies: ["127.0.0.1"],
    logger,
    access: accessWith(),
    providers: {},
  });
  return {
    app: createApp({ pool, gitSha: "3b5aa24", logger, auth }),
    auth,
    close: () => Promise.all([pool.end(), counting.end(), tokens.end()]),
  };
}

/** Holds rate_limit locked against writes until `release`; reads go on. */
async function lockRateLimit() {
  const locker = await migrator.connect();
  await locker.query("begin");
  await locker.query("lock table rate_limit in share row exclusive mode");
  return async () => {
    await locker.query("rollback");
    locker.release();
  };
}

const FROM_THE_PROXY = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

describe("the rate limit's storage", () => {
  it("answers 503 within the deadline while rate_limit is locked, counts again once it is released, and logs no address", async () => {
    const lines: string[] = [];
    const api = apiWithPools(lines);
    const address = freshAddress();
    const signInRequest = () =>
      api.app.request(
        "/sign-in",
        {
          method: "POST",
          headers: {
            origin: BASE,
            "content-type": FORM,
            "x-forwarded-for": address,
          },
          body: new URLSearchParams({ provider: "github" }).toString(),
        },
        FROM_THE_PROXY,
      );
    const release = await lockRateLimit();
    try {
      expect(api.auth.rateLimitPool.options.statement_timeout).toBe(300);
      expect(api.auth.rateLimitPool.options.query_timeout).toBe(1000);
      const stalled = await signInRequest();
      expect(stalled.status).toBe(503);
      expect(stalled.headers.get("retry-after")).toBe("5");
      expect(await errorOf(stalled)).toBe("unavailable");
      expectBrowserHeaders(stalled, "a 503");
    } finally {
      await release();
    }
    // The log says that a count failed and why, and not for whom.
    const logged = lines.join("\n");
    expect(logged).toContain("the rate limit could not be counted");
    expect(logged).not.toContain(address);
    expect(logged).not.toContain("sign-in");
    // Refused, not counted: the sign-in was not let through.
    const after = await signInRequest();
    expect(after.status).not.toBe(503);
    expect(after.status).not.toBe(429);
    const { rows } = await migrator.query<{ count: number }>(
      "select count from rate_limit where key = $1",
      [`${address}|/sign-in/social`],
    );
    expect(rows).toEqual([{ count: 1 }]);
    await api.close();
  });

  it("leaves the pool that checks tokens answering while a flood holds every connection of the count pool", async () => {
    const api = apiWithPools();
    const release = await lockRateLimit();
    const counting = api.auth.rateLimitPool;
    const held: pg.PoolClient[] = [];
    const flood: Promise<Response>[] = [];
    let settled = 0;
    try {
      for (let index = 0; index < counting.options.max; index++)
        held.push(await counting.connect());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      for (let index = 0; index < 60; index++)
        flood.push(
          Promise.resolve(
            api.app.request(
              "/api/auth/ok",
              { headers: { "x-forwarded-for": freshAddress() } },
              FROM_THE_PROXY,
            ),
          ).then((response) => {
            settled++;
            return response;
          }),
        );
      await expect
        .poll(() => counting.waitingCount, { timeout: 30_000 })
        .toBe(60);
      await api.auth.deadlinePool.query("select 1");
      expect(settled).toBe(0);
      expect(counting.waitingCount).toBe(60);
    } finally {
      vi.useRealTimers();
      for (const client of held) client.release();
      try {
        const answered = await Promise.all(flood);
        expect(new Set(answered.map((each) => each.status))).toEqual(
          new Set([503]),
        );
      } finally {
        await release();
        await api.close();
      }
    }
  });

  it("counts no request for the metadata and key set, which anyone may fetch without limit", async () => {
    const api = apiWithPools();
    const address = freshAddress();
    for (const path of [
      "/api/auth/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/api/auth",
      "/api/auth/jwks",
    ])
      for (let asked = 0; asked < 110; asked += 1) {
        const response = await api.app.request(
          path,
          { headers: { "x-forwarded-for": address } },
          FROM_THE_PROXY,
        );
        if (response.status === 429) throw new Error(`${path} was limited`);
        await response.arrayBuffer();
      }
    const { rows } = await migrator.query<{ count: string }>(
      "select count(*) from rate_limit where key like $1",
      [`${address}|%`],
    );
    expect(rows).toEqual([{ count: "0" }]);
    await api.close();
  });

  const COUNT_PATH = "|/sign-in/social";

  it("refuses with the wait in the same statement that counts", async () => {
    const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
    const storage = databaseRateLimitStorage(pool, logger);
    const key = `${freshAddress()}${COUNT_PATH}`;
    for (let taken = 0; taken < 3; taken += 1)
      expect(await storage.consume(key, { window: 10, max: 3 })).toEqual({
        allowed: true,
        retryAfter: null,
      });
    const asked = vi.spyOn(pool, "query");
    const refused = await storage.consume(key, { window: 10, max: 3 });
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfter).toBeGreaterThanOrEqual(1);
    expect(refused.retryAfter).toBeLessThanOrEqual(10);
    expect(asked).toHaveBeenCalledTimes(1);
    await pool.end();
  });

  it("lets a counted request through when only the sweep of old rows fails, and logs it", async () => {
    const real = new pg.Pool({ connectionString: roleUrl("api_rw") });
    const lines: string[] = [];
    const failingSweep = new Proxy(real, {
      get(target, property) {
        if (property !== "query") {
          const other: unknown = Reflect.get(target, property);
          return other;
        }
        return (text: string, values?: unknown[]): Promise<unknown> =>
          text.startsWith("delete")
            ? Promise.reject(new Error("the sweep was refused"))
            : target.query(text, values);
      },
    });
    const storage = databaseRateLimitStorage(
      failingSweep,
      createLogger("error", (line) => lines.push(line)),
    );
    const key = `${freshAddress()}${COUNT_PATH}`;
    // The first count of a key is when the sweep runs.
    expect(await storage.consume(key, { window: 10, max: 3 })).toEqual({
      allowed: true,
      retryAfter: null,
    });
    expect(lines.join("\n")).toContain(
      "old rate limit rows could not be swept",
    );
    expect(lines.join("\n")).not.toContain(key);
    const { rows } = await migrator.query<{ count: number }>(
      "select count from rate_limit where key = $1",
      [key],
    );
    expect(rows).toEqual([{ count: 1 }]);
    await real.end();
  });
});

describe("the pages with a POST form", () => {
  it("send the real Origin when a browser posts them, never null", async () => {
    const { cookie } = await signIn();
    const consent = await consentPageFor(
      await register(),
      cookie,
      "metrics:read",
    );
    const pages = {
      "/sign-in": {
        page: await send("/sign-in"),
        path: "/sign-in",
        body: "provider=github",
      },
      "/consent": {
        page: consent.page,
        path: "/consent",
        body: new URLSearchParams({
          decision: "deny",
          oauth_query: consent.consent.search.slice(1),
        }).toString(),
      },
      "/device": {
        page: await send("/device", { headers: { cookie } }),
        path: "/device",
        body: "user_code=JUNKJUNK",
      },
    };
    for (const [name, { page, path, body }] of Object.entries(pages)) {
      if (page === undefined) throw new Error(`no ${name} page`);
      expect(page.status, name).toBe(200);
      // The sign-in page has its form only where a provider is configured.
      if (name !== "/sign-in")
        expect(await page.clone().text(), name).toMatch(/<form method="post"/i);
      expect(page.headers.get("referrer-policy"), name).not.toBe("no-referrer");
      const browser = formPostHeaders(page);
      expect(browser.origin, name).toBe(BASE);
      const posted = await send(path, {
        method: "POST",
        headers: { cookie, ...browser, "content-type": FORM },
        body,
      });
      expect(await posted.text(), name).not.toContain("origin_refused");
    }
  });

  it("are served under a policy that keeps the Origin, the device pages too", () => {
    expect(CONSENT_PAGE_HEADERS["Referrer-Policy"]).toBe("same-origin");
    expect(SIGN_IN_PAGE_HEADERS).not.toHaveProperty(
      "Referrer-Policy",
      "no-referrer",
    );
  });

  it("still never accept the Origin null that a no-referrer page would send", async () => {
    const { cookie } = await signIn();
    for (const path of ["/consent", "/device", "/sign-in"]) {
      const posted = await send(path, {
        method: "POST",
        headers: { cookie, origin: "null", "sec-fetch-site": "same-origin" },
      });
      expect(posted.status, path).toBe(403);
      expect(await errorOf(posted), path).toBe("origin_refused");
    }
  });
});
