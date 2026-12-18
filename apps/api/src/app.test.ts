import { VERSION } from "./version.js";
import { cerbosUrl } from "../test/database.js";
import { createAuthorizer } from "./access/authorize.js";
import { signInAudit } from "../test/sign-in-audit.js";
import { createServer } from "node:net";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { accessWith } from "../test/access.js";
import { roleUrl } from "../test/database.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/auth.js";
import { createLogger } from "./log.js";

const apiPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => apiPool.end());

function appWith(pool: pg.Pool, lines: string[] = []) {
  const logger = createLogger("info", (line) => lines.push(line));
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL("http://localhost:3000"),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: false,
    trustedProxies: [],
    logger,
    access: accessWith(),
    providers: {},
  });
  return createApp({
    pool,
    gitSha: "3b5aa24",
    logger,
    auth,
    engineHealth: () => Promise.resolve({ ok: true }),
  });
}

/** A port nothing listens on: bound, then released. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("expected a TCP address");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    }),
  );
  return address.port;
}

describe("GET /health", () => {
  it("answers 200 with the version and git sha when select 1 answers through api_rw", async () => {
    const response = await appWith(apiPool).request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      version: VERSION,
      git_sha: "3b5aa24",
      database: { ok: true },
      anfra: { ok: true },
    });
  });

  it("answers 503 when the database is unreachable", async () => {
    const unreachable = new pg.Pool({
      connectionString: `postgresql://api_rw:x@127.0.0.1:${String(await closedPort())}/metrics_book`,
    });
    try {
      const lines: string[] = [];
      const response = await appWith(unreachable, lines).request("/health");
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        version: VERSION,
        git_sha: "3b5aa24",
        database: { ok: false },
        anfra: { ok: true },
      });
      expect(
        lines.map((line) => (JSON.parse(line) as { msg: string }).msg),
      ).toContain("health check failed");
    } finally {
      await unreachable.end();
    }
  });
});

describe("the request log", () => {
  it("writes one JSON line per request with method, route, status, duration and request id, and nothing it was sent", async () => {
    const lines: string[] = [];
    const response = await appWith(apiPool, lines).request(
      "/api/v1/runs?token=query-secret",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer header-secret",
          Cookie: "session=cookie-secret",
        },
        body: "body-secret",
      },
    );
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    expect(Object.keys(line).sort()).toEqual([
      "duration_ms",
      "level",
      "method",
      "msg",
      "request_id",
      "route",
      "status",
      "time",
    ]);
    expect(line).toMatchObject({
      level: "info",
      msg: "request",
      method: "POST",
      // The Authorization header takes it past the gate, and no route
      // answers: the pattern it matched is the middleware's alone.
      route: "/*",
      status: 404,
    });
    expect(line.request_id).toBe(response.headers.get("x-request-id"));
    expect(lines[0]).not.toMatch(/secret/);
  });
});

describe("the api generation header", () => {
  const HEADER = "x-mb-generation";

  it("is on every /api/v1 answer, a refusal and a route that does not exist included", async () => {
    const app = appWith(apiPool);
    const refused = await app.request("/api/v1/shell");
    const missing = await app.request("/api/v1/no-such-route");
    expect(refused.status).toBe(401);
    // A caller with no credential learns nothing of which routes exist.
    expect(missing.status).toBe(401);
    const generation = refused.headers.get(HEADER);
    expect(generation).toMatch(/^[0-9a-f]{32}$/);
    expect(missing.headers.get(HEADER)).toBe(generation);
  });

  it("is the same for every caller of one process, and not on other paths", async () => {
    const app = appWith(apiPool);
    const first = (await app.request("/api/v1/shell")).headers.get(HEADER);
    const other = (
      await app.request("/api/v1/shell", { headers: { cookie: "x=1" } })
    ).headers.get(HEADER);
    expect(other).toBe(first);
    expect((await app.request("/health")).headers.get(HEADER)).toBeNull();
  });

  it("names no build, host or run", async () => {
    const value =
      (await appWith(apiPool).request("/api/v1/shell")).headers.get(HEADER) ??
      "";
    for (const secret of [VERSION, "3b5aa24", "localhost", "metrics"])
      expect(value).not.toContain(secret);
  });
});
