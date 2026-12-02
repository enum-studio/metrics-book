import { cerbosUrl } from "./database.js";
import { createAuthorizer } from "../src/access/authorize.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth/auth.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { migrateDatabase } from "../src/db/migrate.js";
import { createLogger } from "../src/log.js";
import { accessWith } from "./access.js";

const settings = z
  .object({
    mode: z.enum(["prepare", "serve"]),
    port: z.number().int().positive(),
    migrations: z.string(),
  })
  .parse(JSON.parse(readFileSync(0, "utf8")));
const url = (role: string) =>
  `postgresql://${role}:old_volume_test@127.0.0.1:${String(settings.port)}/metrics_book`;

if (settings.mode === "prepare") {
  const client = new pg.Client({ connectionString: url("migrator") });
  await client.connect();
  try {
    await migrate(drizzle({ client }), {
      migrationsFolder: settings.migrations,
    });
    await client.query(
      "insert into \"user\"(id,name,email,provider,email_verified_at_sign_in) values('old-volume-person','Old volume','old-volume@example.com','dev',true)",
    );
  } finally {
    await client.end();
  }
} else {
  await migrateDatabase(url("migrator"));
  const owner = new pg.Pool({ connectionString: url("migrator") });
  try {
    await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
      values('old-volume@example.com','dev',array['viewer'],'old volume fixture','old-volume-person',now())`);
  } finally {
    await owner.end();
  }
  const pool = new pg.Pool({ connectionString: url("api_rw") });
  const audit = new pg.Pool({ connectionString: url("audit_writer") });
  const logger = createLogger("error");
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: createAuditLog(audit, pool),
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "old-volume-synthetic-auth-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: accessWith({ email: "old-volume@example.com", roles: ["viewer"] }),
  });
  const app = createApp({ pool, auth, logger, gitSha: "old-volume-upgrade" });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No HTTP test port");
    const response = await fetch(
      `http://127.0.0.1:${String(address.port)}/api/auth/dev/sign-in`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ email: "old-volume@example.com" }),
      },
    );
    assert.equal(response.status, 200);
    const person = z
      .object({ user: z.object({ id: z.string() }) })
      .parse(await response.json());
    assert.equal(person.user.id, "old-volume-person");
    assert.deepEqual(
      (
        await pool.query('select banned from "user" where id=$1', [
          person.user.id,
        ])
      ).rows,
      [{ banned: false }],
    );
    console.log(
      "Existing volume migrated through 0027 and served HTTP sign-in: 200",
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
    await Promise.all([pool.end(), audit.end()]);
  }
}
