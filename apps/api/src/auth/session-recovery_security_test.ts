import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { afterEach, expect, it } from "vitest";
import type { Pool } from "pg";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { roleUrl } from "../../test/database.js";
import { createApp } from "../app.js";
import {
  auth,
  migrator,
  pool,
  SECRET,
  signIn,
} from "../../test/mcp-harness.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { logger } from "../../test/log-sink.js";
import { createAuth, sessionCookieName } from "./auth.js";

const apps: {
  app: ReturnType<typeof createApp>;
  instance: ReturnType<typeof createAuth>;
}[] = [];
afterEach(() => {
  for (const { app, instance } of apps) {
    app.authenticate.close();
    instance.anonymousLimits?.close();
  }
  apps.length = 0;
});

function openApp(baseUrl: string, credentials: Pool = pool) {
  const instance = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: credentials,
    rateLimitPool: pool,
    audit: signInAudit,
    baseUrl: new URL(baseUrl),
    secret: SECRET,
    devSignIn: true,
    trustedProxies: [],
    logger,
    access: auth.access,
    providers: {},
    anonymous: { version: 1, roles: ["viewer"] },
    readAnonymousDisk: () => Promise.resolve({ bavail: 500, blocks: 1000 }),
  });
  const app = createApp({ pool, gitSha: "3b5aa24", logger, auth: instance });
  apps.push({ app, instance });
  return { app, instance };
}

it.each(["http://localhost:3000", "https://localhost:3000"])(
  "expires a stale cookie and lets the browser sign in again at %s",
  async (baseUrl) => {
    const person = await signIn();
    const { app, instance } = openApp(baseUrl);
    const signed = await instance.handler(
      new Request(`${baseUrl}/api/auth/dev/sign-in`, {
        method: "POST",
        headers: { origin: baseUrl, "content-type": "application/json" },
        body: JSON.stringify({ email: person.email }),
      }),
    );
    expect(signed.status).toBe(200);
    const cookie = signed.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ");
    expect(
      (
        await app.request(`${baseUrl}/api/auth/list-sessions`, {
          headers: { cookie },
        })
      ).status,
    ).toBe(200);
    await migrator.query(
      'delete from session using "user" where session.user_id="user".id and "user".email=$1',
      [person.email],
    );
    for (const [path, method, status] of [
      ["/catalog", "GET", 302],
      ["/sign-in", "GET", 401],
      ["/sign-in", "POST", 401],
    ] as const) {
      const response = await app.request(`${baseUrl}${path}`, {
        method,
        headers: { cookie, accept: "text/html", origin: baseUrl },
      });
      expect(response.status).toBe(status);
      if (status === 302) {
        const location = response.headers.get("location");
        expect(location).toBe("/sign-in?return=%2Fcatalog");
        if (location === null) throw new Error("Missing sign-in redirect");
        const followed = await app.request(new URL(location, baseUrl).href, {
          headers: { accept: "text/html" },
        });
        expect(followed.status).toBe(200);
        expect(followed.headers.get("content-type")).toContain("text/html");
      } else {
        expect(response.headers.get("content-type")).toContain(
          "application/json",
        );
      }
      const expired = response.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${sessionCookieName(instance)}=`));
      expect(expired).toContain("Max-Age=0");
      expect(expired).toContain("Path=/");
      expect(expired).toContain("HttpOnly");
      expect(expired).toContain("SameSite=Lax");
      if (baseUrl.startsWith("https:")) {
        expect(expired).toContain("__Secure-better-auth.session_token=");
        expect(expired).toContain("Secure");
      }
    }
    const page = await app.request(`${baseUrl}/sign-in`, {
      headers: { accept: "text/html" },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const again = await app.request(`${baseUrl}/sign-in`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ dev_email: person.email }).toString(),
    });
    expect(again.status).toBe(303);
    const renewed = again.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ");
    expect(
      (
        await app.request(`${baseUrl}/api/auth/list-sessions`, {
          headers: { cookie: renewed },
        })
      ).status,
    ).toBe(200);
  },
);

it("keeps counting a cleared stale session toward the address failure allowance", async () => {
  const person = await signIn();
  const { app, instance } = openApp(auth.baseUrl.origin);
  await migrator.query(
    'delete from session using "user" where session.user_id="user".id and "user".email=$1',
    [person.email],
  );
  const limits = instance.anonymousLimits;
  if (limits === null) throw new Error("Open app has no limits");
  for (let index = 0; index < 599; index++) limits.failed("unresolved");
  const response = await app.request("/sign-in", {
    headers: { cookie: person.cookie },
  });
  expect(response.status).toBe(401);
  expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(() => {
    limits.checkFailures("unresolved");
  }).toThrow();
  expect(() => {
    limits.checkFailures("192.0.2.1");
  }).not.toThrow();
});

it("does not expire a session when an explicit bearer is the refused credential", async () => {
  const person = await signIn();
  const { app } = openApp(auth.baseUrl.origin);
  const response = await app.request("/sign-in", {
    headers: { cookie: person.cookie, authorization: "Bearer junk" },
  });
  expect(response.status).toBe(401);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(
    (
      await app.request("/api/auth/list-sessions", {
        headers: { cookie: person.cookie },
      })
    ).status,
  ).toBe(200);
});

it("keeps a session cookie when verification is unavailable rather than invalid", async () => {
  const person = await signIn();
  const credentials = deadlinedPool(roleUrl("api_rw"), 100, 200);
  const { app } = openApp(auth.baseUrl.origin, credentials);
  const lock = await migrator.connect();
  await app.authenticate.ready;
  try {
    await lock.query("begin");
    await lock.query("lock table session in access exclusive mode");
    const response = await app.request("/sign-in", {
      headers: { cookie: person.cookie },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
  } finally {
    await lock.query("rollback");
    lock.release();
    await credentials.end();
  }
});
