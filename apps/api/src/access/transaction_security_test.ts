import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "./authorize.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { accessWith } from "../../test/access.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { logger } from "../../test/log-sink.js";
import { createAuth } from "../auth/auth.js";
import { accessDatabase, currentAccessTransaction } from "./transaction.js";
import { sql } from "drizzle-orm";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 1 });
const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
afterAll(() => Promise.all([pool.end(), owner.end()]));

it("shares one transaction and reserves state for explicit admission before the first INSERT", async () => {
  const id = randomUUID();
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: signInAudit,
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: accessWith({ email: `${id}@example.com`, roles: ["viewer"] }),
  });
  const adapter = (await auth.$context).adapter;
  try {
    await adapter.transaction(async (bound) => {
      const transaction = currentAccessTransaction();
      if (!transaction)
        throw new Error("Missing transaction in admission context");
      await transaction.execute(sql`select public.lock_access_state()`);
      // A second connection cannot take the state row even before create runs.
      const blocked = await owner.connect();
      try {
        await blocked.query("begin");
        await expect(
          blocked.query(
            "select 1 from access_state where id for update nowait",
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await blocked.query("rollback");
        blocked.release();
      }
      await bound.create({
        model: "user",
        forceAllowId: true,
        data: {
          id,
          name: "First user",
          email: `${id}@example.com`,
          provider: "dev",
        },
      });
      expect(currentAccessTransaction()).toBe(transaction);
      expect(
        (
          await transaction.execute(
            sql`select id from public."user" where id=${id}`,
          )
        ).rows,
      ).toEqual([{ id }]);
    });
    expect(
      (await owner.query('select id from "user" where id=$1', [id])).rows,
    ).toEqual([{ id }]);
  } finally {
    await owner.query('delete from "user" where id=$1', [id]);
  }
});

it("rolls back identity and admission work together with a one-connection pool", async () => {
  const database = accessDatabase(pool);
  const id = randomUUID();
  await expect(
    database.transaction(async (transaction) => {
      await transaction.execute(
        sql`insert into public."user"(id,name,email,provider) values(${id},'Rollback',${`${id}@example.com`},'dev')`,
      );
      await database.transaction((nested) => {
        expect(nested).toBe(transaction);
        return Promise.reject(new Error("Admission audit failed"));
      });
    }),
  ).rejects.toThrow("Admission audit failed");
  expect(
    (await owner.query('select id from "user" where id=$1', [id])).rows,
  ).toEqual([]);
});

it("finishes a first Better Auth INSERT against concurrent acceptance, revocation and suspension", async () => {
  const id = randomUUID();
  const email = `${id}@example.com`;
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: signInAudit,
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: accessWith({ email, roles: ["viewer"] }),
  });
  const adapter = (await auth.$context).adapter;
  const writers = await Promise.all([
    owner.connect(),
    owner.connect(),
    owner.connect(),
  ]);
  const mutations: Promise<unknown>[] = [];
  try {
    await owner.query(
      "insert into access_assignment(email,provider,roles,created_by,state,expires_at) values($1,'dev','{viewer}','test','pending',now()+interval '1 day')",
      [email],
    );
    await adapter.transaction(async (bound) => {
      const admission = currentAccessTransaction();
      if (!admission) throw new Error("Missing admission transaction");
      await admission.execute(sql`select public.lock_access_state()`);
      await bound.create({
        model: "user",
        forceAllowId: true,
        data: {
          id,
          name: "Concurrent user",
          email,
          provider: "dev",
          emailVerifiedAtSignIn: true,
        },
      });
      const backends: number[] = [];
      for (const [index, writer] of writers.entries()) {
        await writer.query("begin");
        await writer.query("set local statement_timeout='3s'");
        const backend = (
          await writer.query<{ pid: number }>("select pg_backend_pid() as pid")
        ).rows[0];
        if (!backend) throw new Error("Missing mutation backend");
        backends.push(backend.pid);
        mutations.push(
          (async () => {
            try {
              await writer.query("select lock_access_state()");
              if (index === 0)
                await writer.query(
                  "update access_assignment set state='active',accepted_user_id=$1,accepted_at=now() where email=$2 and state='pending'",
                  [id, email],
                );
              else if (index === 1)
                await writer.query(
                  "update access_assignment set state='revoked',revoked_at=now() where email=$1",
                  [email],
                );
              else
                await writer.query(
                  `update "user" set banned=true,ban_reason='Test suspension' where id=$1`,
                  [id],
                );
              await writer.query("commit");
            } finally {
              await writer.query("rollback");
            }
          })(),
        );
      }
      const transaction = currentAccessTransaction();
      if (!transaction) throw new Error("Missing identity transaction");
      let waiting = 0;
      for (let attempt = 0; attempt < 100 && waiting < 3; attempt++) {
        const locks = await transaction.execute<{ count: number }>(
          sql`select count(*)::int as count from pg_locks where pid in (${backends[0]}, ${backends[1]}, ${backends[2]}) and not granted`,
        );
        waiting = locks.rows[0]?.count ?? 0;
      }
      expect(waiting).toBe(3);
    });
    await Promise.all(mutations);
    expect(
      (await owner.query('select banned from "user" where id=$1', [id])).rows,
    ).toEqual([{ banned: true }]);
    expect(
      (
        await owner.query(
          "select state from access_assignment where email=$1",
          [email],
        )
      ).rows,
    ).toEqual([{ state: "revoked" }]);
  } finally {
    await Promise.allSettled(mutations);
    writers.forEach((writer) => {
      writer.release();
    });
    await owner.query("delete from access_assignment where email=$1", [email]);
    await owner.query('delete from "user" where id=$1', [id]);
  }
});
