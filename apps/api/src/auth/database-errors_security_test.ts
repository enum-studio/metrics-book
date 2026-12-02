import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { accessWith } from "../../test/access.js";
import { roleUrl } from "../../test/database.js";
import { createApp } from "../app.js";
import { createLogger } from "../log.js";
import { createAuth } from "./auth.js";
import { describeError } from "./database-errors.js";

/*
 * A failed query's parameters never reach a log line. Each test fails a query
 * that carries a sentinel, as a token or an email would be carried, and
 * reads every line logged.
 */

// jobs_rw holds no grant on Better Auth's tables, so every query it makes
// there fails with 42501, parameters and all.
const unprivileged = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => Promise.all([unprivileged.end(), api.end()]));

function appOn(pool: pg.Pool, lines: string[]) {
  const logger = createLogger("debug", (line) => lines.push(line));
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    // The rate limit counts here, so the query that fails is Better Auth's own.
    deadlinePool: api,
    rateLimitPool: api,
    baseUrl: new URL("http://localhost:3000"),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    logger,
    // Each query here fails before anyone is let in.
    access: accessWith(),
    providers: {},
  });
  return createApp({ pool, gitSha: "3b5aa24", logger, auth });
}

describe("a failed query in a log line", () => {
  it("keeps Postgres's code, constraint and message, and drops the query's own", async () => {
    const sentinel = `sentinel-${randomUUID()}`;
    const error: unknown = await drizzle({ client: api })
      .execute(sql`delete from "user" where id = ${sentinel}`)
      .catch((caught: unknown) => caught);
    expect(String(error)).toContain(sentinel);

    expect(describeError(error)).toEqual({
      error: "database query failed",
      sqlstate: "42501",
      cause: "permission denied for table user",
    });
  });

  it("drops even Postgres's message for a data exception, which quotes the value", async () => {
    const sentinel = `sentinel-${randomUUID()}`;
    const error: unknown = await drizzle({ client: api })
      .execute(sql`select ${sentinel}::int`)
      .catch((caught: unknown) => caught);
    expect(JSON.stringify(describeError(error))).not.toContain(sentinel);
    expect(describeError(error)).toMatchObject({ sqlstate: "22P02" });
  });

  it("holds no parameter when Better Auth's query fails", async () => {
    const lines: string[] = [];
    const sentinel = `sentinel-${randomUUID()}`;
    const response = await appOn(unprivileged, lines).request(
      "/api/auth/dev/sign-in",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: `${sentinel}@example.com` }),
      },
    );
    expect(response.status).toBe(500);
    expect(lines.join("\n")).toContain('"sqlstate":"42501"');
    expect(lines.join("\n")).not.toContain(sentinel);
  });

  it("reaches neither stderr nor console.error when a query fails inside an endpoint", async () => {
    const lines: string[] = [];
    const sentinel = `sentinel-${randomUUID()}`;
    const stderr = vi.spyOn(process.stderr, "write");
    const consoleError = vi.spyOn(console, "error");
    // Postgres refuses the NUL byte (22021) in the dev sign-in's own query.
    const response = await appOn(api, lines).request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `\u0000${sentinel}@example.com` }),
    });
    const printed = [...stderr.mock.calls, ...consoleError.mock.calls];
    stderr.mockRestore();
    consoleError.mockRestore();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal" });
    expect(lines.join("\n")).toContain('"sqlstate":"22021"');
    expect(lines.join("\n")).not.toContain(sentinel);
    expect(printed.map((call) => call.map(String).join(" "))).not.toEqual(
      expect.arrayContaining([expect.stringContaining(sentinel)]),
    );
  });

  it("holds no parameter when a route's query fails", async () => {
    const lines: string[] = [];
    const sentinel = `sentinel-${randomUUID()}`;
    const app = appOn(api, lines);
    app.get("/test/failing-query", async () => {
      await drizzle({ client: api }).execute(
        sql`delete from "user" where id = ${sentinel}`,
      );
      throw new Error("the delete above throws first");
    });
    const response = await app.request("/test/failing-query", {
      headers: { authorization: "Bearer anything" },
    });
    expect(response.status).toBe(500);
    expect(lines.join("\n")).toContain('"sqlstate":"42501"');
    expect(lines.join("\n")).not.toContain(sentinel);
  });
});
