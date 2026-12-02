import { createHmac } from "node:crypto";
import { sessionPerson } from "./authenticate.js";
import { sessionCookieName } from "./auth.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { z } from "zod";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { accessWith } from "../../test/access.js";
import { logger } from "../../test/log-sink.js";
import { createAuditLog } from "../audit/audit-log.js";
import { currentAccessTransaction } from "../access/transaction.js";
import { createAuth } from "./auth.js";
import { CLI_CLIENT_ID } from "./oauth.js";

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const pool = new pg.Pool({
  connectionString: roleUrl("api_rw"),
  statement_timeout: 30_000,
  lock_timeout: 500,
});
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
  max: 1,
});
afterAll(() => Promise.all([owner.end(), pool.end(), auditPool.end()]));

function authentication(email: string) {
  return createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: createAuditLog(auditPool, pool),
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "identity-locks-synthetic-auth-secret-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: accessWith({ email, roles: ["viewer"] }),
  });
}

it("issues an unauthenticated device code while an access change holds state", async () => {
  const auth = authentication(`${randomUUID()}@example.com`);
  const request = () =>
    auth.handler(
      new Request("http://localhost:3000/api/auth/device/code", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: CLI_CLIENT_ID,
          scope: "metrics:read offline_access",
          resource: "http://localhost:3000/api/v1",
        }),
      }),
    );
  expect((await request()).status).toBe(200);
  const blocker = await owner.connect();
  try {
    await blocker.query("begin");
    await blocker.query("select lock_access_state()");
    expect((await request()).status).toBe(200);
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
});

it("commits an unproved user without waiting on access state", async () => {
  const id = randomUUID();
  const auth = authentication(`${id}@example.com`);
  const { adapter } = await auth.$context;
  const blocker = await owner.connect();
  try {
    await blocker.query("begin");
    await blocker.query("select lock_access_state()");
    await adapter.transaction(async (bound) => {
      await bound.create({
        model: "user",
        forceAllowId: true,
        data: { id, email: `${id}@example.com`, name: "New", provider: "dev" },
      });
    });
    expect(
      (await owner.query('select id from "user" where id=$1', [id])).rows,
    ).toEqual([{ id }]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    await owner.query('delete from "user" where id=$1', [id]);
  }
});

it("does not take access state for name or theme updates", async () => {
  const id = randomUUID();
  await owner.query(
    "insert into \"user\"(id,name,email,provider) values($1,'Profile',$2,'dev')",
    [id, `${id}@example.com`],
  );
  const blocker = await owner.connect();
  try {
    await blocker.query("begin");
    await blocker.query("select lock_access_state()");
    await pool.query(
      "update \"user\" set name='Renamed',theme='dark' where id=$1",
      [id],
    );
    expect(
      (await pool.query('select name,theme from "user" where id=$1', [id]))
        .rows,
    ).toEqual([{ name: "Renamed", theme: "dark" }]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    await owner.query('delete from "user" where id=$1', [id]);
  }
});

it("releases the access transaction before a denied sign-in waits for its audit pool", async () => {
  const id = randomUUID();
  const email = `${id}@refused.example.com`;
  const auth = authentication(`${randomUUID()}@example.com`);
  const context = await auth.$context;
  const heldAudit = await auditPool.connect();
  const signing = context.adapter
    .transaction(async () => {
      const transaction = currentAccessTransaction();
      if (!transaction) throw new Error("Missing identity transaction");
      await transaction.execute(sql`select public.lock_access_state()`);
      const response = await auth.handler(
        new Request("http://localhost:3000/api/auth/dev/sign-in", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
          },
          body: JSON.stringify({ email }),
        }),
      );
      expect(response.status).toBe(403);
      throw new Error("Refused sign-in");
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  const observer = await owner.connect();
  try {
    const deadline = Date.now() + 3000;
    while (auditPool.waitingCount === 0 && Date.now() < deadline)
      await owner.query("select 1");
    expect(auditPool.waitingCount).toBe(1);
    await observer.query("begin");
    await observer.query(
      "select 1 from access_state where id for update nowait",
    );
    await observer.query("rollback");
  } finally {
    await observer.query("rollback");
    observer.release();
    heldAudit.release();
    expect(await signing).toMatchObject({ message: "Refused sign-in" });
    expect(
      (
        await owner.query(
          "select decision from audit_event where action='sign_in' and principal_id=$1",
          [email],
        )
      ).rows,
    ).toEqual([{ decision: "deny" }]);
    await owner.query("delete from audit_event where principal_id=$1", [email]);
  }
});

it("persists pending device-poll backoff while an access change holds state", async () => {
  const auth = authentication(`${randomUUID()}@example.com`);
  const post = (path: string, fields: Record<string, string>) =>
    auth.handler(
      new Request(`http://localhost:3000/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields),
      }),
    );
  const started = await post("/device/code", {
    client_id: CLI_CLIENT_ID,
    scope: "metrics:read offline_access",
    resource: "http://localhost:3000/api/v1",
  });
  expect(started.status).toBe(200);
  const { device_code, user_code } = z
    .object({ device_code: z.string(), user_code: z.string() })
    .parse(await started.json());
  const poll = () =>
    post("/oauth2/token", {
      client_id: CLI_CLIENT_ID,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code,
      resource: "http://localhost:3000/api/v1",
    });
  const blocker = await owner.connect();
  try {
    await blocker.query("begin");
    await blocker.query("select lock_access_state()");
    const pending = await poll();
    expect(pending.status).toBe(400);
    expect(await pending.json()).toMatchObject({
      error: "authorization_pending",
    });
    const recorded = await owner.query<{ last_polled_at: Date | null }>(
      "select last_polled_at from device_code where user_code=$1",
      [user_code],
    );
    expect(recorded.rows).toHaveLength(1);
    expect(recorded.rows[0]?.last_polled_at).toBeInstanceOf(Date);
    const repeated = await poll();
    expect(repeated.status).toBe(400);
    expect(await repeated.json()).toMatchObject({ error: "slow_down" });
  } finally {
    await blocker.query("rollback");
    blocker.release();
    await owner.query("delete from device_code where user_code=$1", [
      user_code,
    ]);
  }
});

it("never authorizes an unproved foundation session without a database grant", async () => {
  const id = randomUUID();
  const auth = authentication(`${id}@example.com`);
  const { adapter } = await auth.$context;
  try {
    await adapter.transaction(async (bound) => {
      await bound.create({
        model: "user",
        forceAllowId: true,
        data: {
          id,
          email: `${id}@example.com`,
          name: "Foundation",
          provider: "dev",
        },
      });
    });
    // Seed an existing credential directly; the adapter now refuses its creation.
    await owner.query(
      "insert into session(id,user_id,token,expires_at,updated_at) values($1,$1,$1,now()+interval '1 minute',now())",
      [id],
    );
    const signature = createHmac(
      "sha256",
      "identity-locks-synthetic-auth-secret-at-least-32-characters",
    )
      .update(id)
      .digest("base64");
    const headers = new Headers({
      cookie: `${sessionCookieName(auth)}=${encodeURIComponent(`${id}.${signature}`)}`,
    });
    expect(await auth.api.getSession({ headers })).not.toBeNull();
    expect(await sessionPerson(auth, headers)).toBe("removed");
    expect(
      (
        await owner.query(
          "select count(*)::int as count from access_assignment where email=$1",
          [`${id}@example.com`],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
  } finally {
    await owner.query('delete from "user" where id=$1', [id]);
  }
});

it("refuses an unproved session create outside endpoint context without a database grant", async () => {
  const id = randomUUID();
  const { adapter } = await authentication(`${id}@example.com`).$context;
  await owner.query(
    "insert into \"user\"(id,name,email,provider) values($1,'Unproved',$2,'dev')",
    [id, `${id}@example.com`],
  );
  try {
    await expect(
      adapter.create({
        model: "session",
        forceAllowId: true,
        data: {
          id,
          userId: id,
          token: id,
          expiresAt: new Date(Date.now() + 60_000),
          updatedAt: new Date(),
        },
      }),
    ).rejects.toMatchObject({ body: { code: "access_denied" } });
    expect(
      (await owner.query("select id from session where user_id=$1", [id])).rows,
    ).toEqual([]);
  } finally {
    await owner.query('delete from "user" where id=$1', [id]);
  }
});
