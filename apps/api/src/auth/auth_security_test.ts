import {
  grantAccess,
  resetAccessFixtures,
} from "../../test/database-grants.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomInt, randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { serve } from "@hono/node-server";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { accessWith } from "../../test/access.js";
import { roleUrl } from "../../test/database.js";
import { createApp, MAX_BODY_BYTES, MAX_URL_LENGTH } from "../app.js";
import { logger } from "../../test/log-sink.js";
import { cookiePrefixFor, createAuth } from "./auth.js";
import { servedAuthRoutes } from "./routes.js";

const pools = [1, 2].map(
  () => new pg.Pool({ connectionString: roleUrl("api_rw") }),
);
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const EMAIL_DOMAIN = `session-cookie-${randomUUID()}.example.com`;
/** A client address of this run's own, so its rate-limit rows are no other's. */
function randomAddress(): string {
  return `10.${String(randomInt(256))}.${String(randomInt(256))}.${String(randomInt(1, 255))}`;
}
const CLIENT = randomAddress();
const SPOOFED = randomAddress();
// The proxy is the socket's peer; in process, app.request is given one.
const PROXIES = ["127.0.0.1"];
const FROM_THE_PROXY = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
/** ::1 as Better Auth keys a rate limit: its /64, written out. */
const LOOPBACK_V6 = "0000:0000:0000:0000:0000:0000:0000:0000";
afterAll(async () => {
  await resetAccessFixtures();
  await migrator.query(`delete from "user" where email like $1`, [
    `%@${EMAIL_DOMAIN}`,
  ]);
  await migrator.query("delete from rate_limit where key like $1", [
    `${CLIENT}|%`,
  ]);
  await migrator.query("delete from rate_limit where key = $1", [
    `${LOOPBACK_V6}|/error`,
  ]);
  await Promise.all([...pools, migrator].map((pool) => pool.end()));
});

/** One api process: its own pool, its own Better Auth, the shared database. */
function apiOn(
  pool: pg.Pool,
  baseUrl = "http://localhost:3000",
  trustedProxies = PROXIES,
) {
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL(baseUrl),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies,
    logger,
    access: accessWith({ email: `someone@${EMAIL_DOMAIN}`, roles: ["viewer"] }),
    providers: {},
  });
  return { auth, app: createApp({ pool, gitSha: "3b5aa24", logger, auth }) };
}

/** A Set-Cookie header as its name and a map of its attributes, keys lowercased. */
function parseSetCookie(header: string) {
  const [pair = "", ...attributes] = header.split("; ");
  return {
    name: pair.slice(0, pair.indexOf("=")),
    attributes: Object.fromEntries(
      attributes.map((attribute) => {
        const [key = "", value] = attribute.split("=");
        return [key.toLowerCase(), value ?? true];
      }),
    ),
  };
}

async function sessionCookieOf(baseUrl: string) {
  const [pool] = pools;
  if (pool === undefined) throw new Error("no pool");
  await grantAccess([{ email: `someone@${EMAIL_DOMAIN}`, roles: ["viewer"] }]);
  const response = await apiOn(pool, baseUrl).app.request(
    "/api/auth/dev/sign-in",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `someone@${EMAIL_DOMAIN}` }),
    },
  );
  expect(response.status).toBe(200);
  const cookies = response.headers.getSetCookie();
  expect(cookies).toHaveLength(1);
  return parseSetCookie(cookies.join(""));
}

describe("the session cookie", () => {
  it("is __Host-, for this host and path / alone, HttpOnly, Secure and SameSite=Lax on an https base URL", async () => {
    expect(await sessionCookieOf("https://metrics.example.com")).toEqual({
      name: "__Host-better-auth.session_token",
      // No Domain: a browser refuses the prefix with one, and without Secure
      // or with another path.
      attributes: {
        "max-age": "86400",
        path: "/",
        httponly: true,
        secure: true,
        samesite: "Lax",
      },
    });
  });

  it("keeps HttpOnly and SameSite=Lax on http, where a browser would drop a Secure cookie", async () => {
    expect(await sessionCookieOf("http://localhost:3000")).toEqual({
      name: "better-auth-3000.session_token",
      attributes: {
        "max-age": "86400",
        path: "/",
        httponly: true,
        samesite: "Lax",
      },
    });
  });

  it("carries the port on a plain-http base URL, so two stacks on one host keep their own", async () => {
    expect(cookiePrefixFor(new URL("http://localhost:39538"))).toBe(
      "better-auth-39538",
    );
    expect(cookiePrefixFor(new URL("http://localhost"))).toBe("better-auth-80");
    expect((await sessionCookieOf("http://localhost:3100")).name).toBe(
      "better-auth-3100.session_token",
    );
    expect((await sessionCookieOf("http://localhost:39538")).name).toBe(
      "better-auth-39538.session_token",
    );
    expect((await sessionCookieOf("https://metrics.example.com")).name).toBe(
      "__Host-better-auth.session_token",
    );
    expect((await sessionCookieOf("https://metrics.example.com:8443")).name)
      // A browser keeps cookies by host, so the port would hold nothing apart.
      .toBe("__Host-better-auth.session_token");
  });

  it("signs nobody in under its name from before __Host-, and is cleared", async () => {
    const [pool] = pools;
    if (pool === undefined) throw new Error("no pool");
    const baseUrl = "https://metrics.example.com";
    const { app } = apiOn(pool, baseUrl);
    await grantAccess([
      { email: `someone@${EMAIL_DOMAIN}`, roles: ["viewer"] },
    ]);
    const signedIn = await app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `someone@${EMAIL_DOMAIN}` }),
    });
    const now = (signedIn.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
    const old = now.replace(/^__Host-/u, "__Secure-");
    expect(old).toMatch(/^__Secure-better-auth\.session_token=./u);
    const session = async (cookie: string) => {
      const response = await app.request("/api/auth/get-session", {
        headers: { cookie },
      });
      return {
        person: await response.json(),
        set: response.headers.getSetCookie(),
      };
    };
    expect(await session(now)).toMatchObject({
      person: { user: { email: `someone@${EMAIL_DOMAIN}` } },
      set: [],
    });
    const refused = await session(old);
    expect(refused.person).toBeNull();
    expect(refused.set.map(parseSetCookie)).toEqual([
      {
        name: "__Secure-better-auth.session_token",
        attributes: {
          "max-age": "0",
          path: "/",
          httponly: true,
          secure: true,
          samesite: "Lax",
        },
      },
    ]);
    // A browser with the old one is sent to sign in like any other.
    const page = await app.request("/catalog", {
      headers: { cookie: old, accept: "text/html" },
    });
    expect(page.status).toBe(302);
    expect(page.headers.getSetCookie().join()).toContain("Max-Age=0");
    // One a sibling host planted beside the real one changes nothing.
    expect((await session(`${old.slice(0, -4)}AAAA; ${now}`)).person).toEqual(
      expect.objectContaining({
        user: expect.objectContaining({
          email: `someone@${EMAIL_DOMAIN}`,
        }) as unknown,
      }),
    );
  });

  it("is not accepted by another port's api, though both share a database and a secret", async () => {
    const [pool] = pools;
    if (pool === undefined) throw new Error("no pool");
    await grantAccess([
      { email: `someone@${EMAIL_DOMAIN}`, roles: ["viewer"] },
    ]);
    const one = apiOn(pool, "http://localhost:3100").app;
    const other = apiOn(pool, "http://localhost:39538").app;
    const signedIn = await one.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `someone@${EMAIL_DOMAIN}` }),
    });
    expect(signedIn.status).toBe(200);
    const cookie = (signedIn.headers.getSetCookie()[0] ?? "").split(";")[0];
    expect(cookie).toMatch(/^better-auth-3100\.session_token=/);
    const read = async (app: typeof one): Promise<unknown> =>
      await (
        await app.request("/api/auth/get-session", { headers: { cookie } })
      ).json();
    expect(await read(one)).toMatchObject({
      user: { email: `someone@${EMAIL_DOMAIN}` },
    });
    expect(await read(other)).toBeNull();
  });
});

// Each test here opens Postgres connections, and some a real socket. Under a
// loaded machine (parallel agents, Docker short of memory) one took longer
// than the 5 s default and passed alone, so the limit is raised rather than
// the test retried: a retry could hide a real hang.
describe("rate limiting", { timeout: 20_000 }, () => {
  it("counts in Postgres, so a second api on the same database refuses the request after the limit", async () => {
    const [first, second] = pools.map((pool) => apiOn(pool));
    if (first === undefined || second === undefined)
      throw new Error("expected two apis");
    const { max } = (await first.auth.$context).rateLimit;
    // As the proxy forwards it: the client's own entry, then the address
    // the proxy saw, which is the one counted.
    const request = { headers: { "x-forwarded-for": `${SPOOFED}, ${CLIENT}` } };

    for (let count = 0; count < max; count += 1) {
      const response = await first.app.request(
        "/api/auth/ok",
        request,
        FROM_THE_PROXY,
      );
      expect(response.status).toBe(200);
    }
    const refused = await second.app.request(
      "/api/auth/ok",
      request,
      FROM_THE_PROXY,
    );

    expect(refused.status).toBe(429);
    const { rows } = await migrator.query(
      "select count from rate_limit where key = $1",
      [`${CLIENT}|/ok`],
    );
    expect(rows).toEqual([{ count: max }]);
    expect(await rowsFor(SPOOFED)).toEqual([]);
  });

  it("believes no forwarded header when no proxy is named", async () => {
    const [pool] = pools;
    if (pool === undefined) throw new Error("no pool");
    const claimed = randomAddress();
    const response = await apiOn(pool, undefined, []).app.request(
      "/api/auth/error",
      { headers: { "x-forwarded-for": claimed } },
      FROM_THE_PROXY,
    );
    expect(response.status).toBe(200);
    expect(await rowsFor(claimed)).toEqual([]);
  });

  it("answers an in-process request, which has no peer, and believes none of its forwarded header", async () => {
    const [pool] = pools;
    if (pool === undefined) throw new Error("no pool");
    const claimed = randomAddress();
    // 127.0.0.1 trusted: a header passed on would be believed.
    const response = await apiOn(pool).app.request("/api/auth/error", {
      headers: { "x-forwarded-for": `${claimed}, 127.0.0.1` },
    });
    expect(response.status).toBe(200);
    expect(await rowsFor(claimed)).toEqual([]);
  });

  // Over ::1, whose rate-limit key is its /64, all zeros: Better Auth's own
  // fallback when it finds no address is 127.0.0.1, so a dropped peer shows.
  describe("over a real socket from ::1", () => {
    /** GET /api/auth/error claiming another address, the reply's status. */
    async function claiming(trustedProxies: string[], claimed: string) {
      const [pool] = pools;
      if (pool === undefined) throw new Error("no pool");
      const server = serve({
        fetch: apiOn(pool, undefined, trustedProxies).app.fetch,
        port: 0,
        hostname: "::1",
      });
      await new Promise((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("expected a TCP address");
      const { port } = address;
      const socket = createConnection({ host: "::1", port });
      socket.write(
        [
          "GET /api/auth/error HTTP/1.1",
          "Host: localhost",
          `X-Forwarded-For: ${claimed}`,
          "Connection: close",
          "",
          "",
        ].join("\r\n"),
      );
      let reply = "";
      for await (const chunk of socket) reply += String(chunk);
      server.close();
      return reply.split(" ")[1];
    }

    it("counts the peer, not the address a client claims, when the peer is no proxy", async () => {
      const claimed = randomAddress();
      expect(await claiming(["192.0.2.1"], claimed)).toBe("200");
      expect(await rowsFor(claimed)).toEqual([]);
      expect(await rowsFor(LOOPBACK_V6)).toContainEqual({
        key: `${LOOPBACK_V6}|/error`,
      });
    });

    it("counts the forwarded client when the peer is a trusted proxy", async () => {
      expect(await claiming(["::1"], CLIENT)).toBe("200");
      expect(await rowsFor(CLIENT)).toContainEqual({ key: `${CLIENT}|/error` });
    });
  });

  it("writes no row for a path Better Auth is never asked", async () => {
    const [pool] = pools;
    if (pool === undefined) throw new Error("no pool");
    const { app } = apiOn(pool);
    const marker = randomUUID();
    for (let count = 0; count < 50; count += 1) {
      const response = await app.request(
        `/api/auth/${marker}/${randomUUID()}`,
        { headers: { "x-forwarded-for": CLIENT } },
      );
      expect(response.status).toBe(404);
    }
    const { rows } = await migrator.query(
      "select key from rate_limit where key like $1",
      [`%${marker}%`],
    );
    expect(rows).toEqual([]);
  });
});

async function rowsFor(address: string): Promise<{ key: string }[]> {
  const { rows } = await migrator.query<{ key: string }>(
    "select key from rate_limit where key like $1",
    [`${address}|%`],
  );
  return rows;
}

describe("the routes Better Auth is asked", () => {
  const [pool] = pools;
  if (pool === undefined) throw new Error("no pool");
  const { auth, app } = apiOn(pool);
  // Every endpoint Better Auth has, as "METHOD /path"; server-only ones have no path.
  const endpoints = Object.values(auth.api).flatMap(({ path, options }) => {
    const methods = [options.method].flat();
    return typeof path === "string"
      ? methods.map((method) => `${method} ${path}`)
      : [];
  });

  it("are each one of Better Auth's own, by method and path", async () => {
    const served = [...servedAuthRoutes(await auth.$context)];
    expect(served.filter((route) => route.includes("/callback/"))).toEqual([]);
    expect(endpoints).toEqual(expect.arrayContaining(served));
  });

  it("leave every other endpoint answering 404, as an unknown path does", async () => {
    const served = servedAuthRoutes(await auth.$context);
    const unknown = await app.request(`/api/auth/${randomUUID()}`);
    const refused = endpoints.filter((route) => !served.has(route));
    expect(refused).toEqual(
      expect.arrayContaining([
        "POST /sign-up/email",
        "POST /sign-in/social",
        "POST /update-user",
        "POST /delete-user",
        "POST /unlink-account",
      ]),
    );
    for (const route of refused) {
      const [method = "", path = ""] = route.split(" ");
      const response = await app.request(
        `/api/auth${path.replace(/:[^/]+/g, "sample")}`,
        { method },
      );
      expect(response.status, route).toBe(404);
      expect(await response.text(), route).toBe(await unknown.clone().text());
    }
  });
});

describe("the limits ahead of the gate", () => {
  const [pool] = pools;
  if (pool === undefined) throw new Error("no pool");
  const { app } = apiOn(pool);
  const post = (size: number) =>
    app.request("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(size),
    });

  it("refuses a body over 1 MiB with 413, before Better Auth reads it", async () => {
    expect((await post(MAX_BODY_BYTES + 1)).status).toBe(413);
    expect((await post(MAX_BODY_BYTES)).status).not.toBe(413);
  });

  it("refuses a URL over 2 KiB with 414, before the gate", async () => {
    const path = `/api/v1/runs?${"q".repeat(MAX_URL_LENGTH)}`;
    expect((await app.request(path)).status).toBe(414);
  });
});
