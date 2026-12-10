import { brandJson } from "./brand.js";
import { grantAccess } from "./database-grants.js";
import { signInAudit } from "./sign-in-audit.js";
import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { loadSpa } from "../src/spa/spa.js";
import { DEFAULT_BRAND } from "../src/brand/load.js";
import { z } from "zod";
import { createAuthorizer } from "../src/access/authorize.js";
import type { AssignmentRule } from "../src/access/project-access.js";
import { createApp } from "../src/app.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { createAuth } from "../src/auth/auth.js";
import { deadlinedPool } from "../src/services/deadlined-pool.js";
import { createPreferences } from "../src/services/preferences.js";
import { cerbosUrl, roleUrl } from "./database.js";
import setup from "./global-setup.js";
import { createLogger } from "../src/log.js";

const logger = createLogger("error");

export async function startPreferencesWeb(
  extra: Pick<
    Parameters<typeof createApp>[0],
    "catalog" | "search" | "spa"
  > = {},
) {
  await setup();
  const pool = deadlinedPool(roleUrl("api_rw"));
  const migrator = deadlinedPool(roleUrl("migrator"));
  const auditPool = deadlinedPool(roleUrl("audit_writer"));
  const assignments: AssignmentRule[] = [];
  await grantAccess(assignments, ["dev"], assignments, true);
  const domain = `preferences-${randomUUID()}.example.com`;
  const baseUrl = new URL("http://localhost:3000");
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl,
    secret: "preferences-web-test-only-secret-value",
    devSignIn: true,
    trustedProxies: [],
    logger,
    access: { assignments, serviceAccounts: new Map(), apps: new Map() },
    providers: {},
  });
  const rootPath = fileURLToPath(new URL("../../../", import.meta.url));
  const palette = execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      "from pathlib import Path; import sys; from metrics_book.brand.edit import load; from metrics_book.palettes.render import stylesheet; print(stylesheet(load(Path(sys.argv[1])).colours))",
      join(rootPath, "examples/ecommerce"),
    ],
    { cwd: rootPath },
  );
  const app = createApp({
    ...extra,
    // The web tests serve the build they made; an api test passes its own.
    spa: extra.spa ?? loadSpa(join(rootPath, "apps/web/dist")),
    brand: {
      ...DEFAULT_BRAND,
      name: "Acme",
      files: new Map([
        [
          "brand.json",
          {
            body: new TextEncoder().encode(
              JSON.stringify(
                brandJson({
                  name: "Acme",
                  locale: DEFAULT_BRAND.locale,
                  currency: DEFAULT_BRAND.currency,
                  paths: {},
                }),
              ),
            ),
            type: "application/json",
          },
        ],
        ["palette.css", { body: new Uint8Array(palette), type: "text/css" }],
      ]),
    },
    pool,
    auth,
    gitSha: "preferences-test",
    logger,
    preferences: createPreferences({
      pool,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, pool),
    }),
  });
  const harness = new Hono();
  harness.post("/__test/person", async (c) => {
    const { roles } = z
      .object({ roles: z.array(z.string()) })
      .parse(await c.req.json());
    const email = `${randomUUID()}@${domain}`;
    const assignment = {
      email,
      roles: roles.length === 0 ? ["no_permissions"] : roles,
    };
    assignments.push(assignment);
    await grantAccess([assignment], ["dev"], assignment, true);
    const signed = await app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    if (signed.status !== 200)
      throw new Error(`Test sign-in answered ${String(signed.status)}`);
    return c.text(
      signed.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; "),
    );
  });
  harness.post("/__test/refuse", async (c) => {
    const { email } = z.object({ email: z.string() }).parse(await c.req.json());
    const assignment = assignments.find((rule) => rule.email === email);
    if (!assignment) throw new Error("No test assignment");
    await grantAccess([], ["dev"], assignment, true);
    return c.body(null, 204);
  });
  harness.route("/", app);
  let origin = "";
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const listening = serve(
      { fetch: harness.fetch, hostname: "127.0.0.1", port: 0 },
      (address) => {
        origin = `http://127.0.0.1:${String(address.port)}`;
        resolve(listening);
      },
    );
  });
  return {
    origin,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
      for (const assignment of assignments)
        await grantAccess([], ["dev"], assignment, true);
      await migrator.query('delete from "user" where email like $1', [
        `%@${domain}`,
      ]);
      await Promise.all([pool.end(), migrator.end(), auditPool.end()]);
    },
  };
}
