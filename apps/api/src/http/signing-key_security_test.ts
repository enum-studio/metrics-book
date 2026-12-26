import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { accessWith } from "../../test/access.js";
import { roleUrl } from "../../test/database.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
import { logger } from "../../test/log-sink.js";
import { createStartPatience } from "../services/start-patience.js";
import { stallingDatabase } from "../../test/stalling-database.js";
import { ensureSigningKey } from "./signing-key.js";

/*
 * Better Auth makes a signing key on the first GET of its key set when there
 * is none, so on a fresh install anyone could make as many as they sent
 * requests. The api makes the one it needs before it listens, and the
 * database refuses a second live key.
 *
 * The cases run in a schema of their own holding a copy of the jwks table
 * (indexes included), so emptying it cannot take the key the other test files
 * verify tokens against.
 */

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const pools: pg.Pool[] = [];

beforeAll(async () => {
  await migrator.query("drop schema if exists jwks_test cascade");
  await migrator.query("create schema jwks_test");
  await migrator.query(
    "create table jwks_test.jwks (like public.jwks including all)",
  );
  await migrator.query("grant usage on schema jwks_test to api_rw");
  await migrator.query(
    "grant select, insert, update, delete on jwks_test.jwks to api_rw",
  );
});

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  await migrator.query("drop schema if exists jwks_test cascade");
  await migrator.query("drop schema if exists jwks_migration_test cascade");
  await migrator.end();
});

/** The schema's jwks table emptied, and a pool that sees it before the real one. */
async function emptyJwks(limits: pg.PoolConfig = {}) {
  await migrator.query("truncate jwks_test.jwks");
  const pool = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    options: "-c search_path=jwks_test,public",
    ...limits,
  });
  pools.push(pool);
  const keys = async () =>
    (
      await migrator.query<{ id: string; expires_at: Date | null }>(
        "select id, expires_at from jwks_test.jwks",
      )
    ).rows;
  return { pool, keys };
}

/** One api instance over the pool, as main.ts makes it. */
function instanceOn(pool: pg.Pool) {
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL("http://localhost:3000"),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: false,
    trustedProxies: ["127.0.0.1"],
    logger,
    access: accessWith(),
    providers: {},
  });
  return { auth, app: createApp({ pool, gitSha: "3b5aa24", logger, auth }) };
}

describe("the signing key", () => {
  it("exists before the server listens, so a burst of GETs on a fresh install makes none", async () => {
    const { pool, keys } = await emptyJwks();
    const { auth, app } = instanceOn(pool);
    expect(await keys()).toEqual([]);

    await ensureSigningKey(auth);
    const [made] = await keys();
    expect(made).toBeDefined();
    // Better Auth counts a key with a future expiry as live too, so the index
    // (which sees only keys with no expiry) stops the race only while the keys
    // made here never expire. Setting jwks.rotationInterval would give them an
    // expiry and quietly bypass it: this fails then.
    expect(made?.expires_at).toBeNull();

    const answers = await Promise.all(
      Array.from({ length: 300 }, async () =>
        app.request(
          "/api/auth/jwks",
          { headers: { "x-forwarded-for": "203.0.113.50" } },
          { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
        ),
      ),
    );
    expect(new Set(answers.map((each) => each.status))).toEqual(new Set([200]));
    expect(await keys()).toEqual([made]);
    const published: unknown = await answers[0]?.json();
    expect(Reflect.get(Object(published), "keys")).toHaveLength(1);
  });

  it("is made once when two instances start together, and again by none", async () => {
    const { pool, keys } = await emptyJwks();
    const instances = [instanceOn(pool), instanceOn(pool)];
    await Promise.all(instances.map(({ auth }) => ensureSigningKey(auth)));
    expect(await keys()).toHaveLength(1);
    await Promise.all(instances.map(({ auth }) => ensureSigningKey(auth)));
    expect(await keys()).toHaveLength(1);
  });

  it("leaves its lock to the next instance when the lock's answer came too late", async () => {
    const database = await stallingDatabase(
      roleUrl("api_rw"),
      "pg_advisory_lock",
    );
    onTestFinished(database.close);
    const { pool, keys } = await emptyJwks({
      connectionString: database.url,
      connectionTimeoutMillis: 2_000,
      query_timeout: 1_000,
    });
    const { auth } = instanceOn(pool);
    const waiting = vi.fn(database.answer);

    await createStartPatience(waiting).step("signing key", () =>
      ensureSigningKey(auth),
    );

    expect([database.stalls(), waiting.mock.calls.length]).toEqual([1, 1]);
    expect(await keys()).toHaveLength(1);
    // This instance lives on, and another one can start.
    await expect
      .poll(async () => {
        const { rows } = await migrator.query<{ free: boolean }>(
          "select pg_try_advisory_xact_lock(hashtext('metrics_book.signing_key')) as free",
        );
        return rows[0]?.free;
      })
      .toBe(true);
  });

  it("is refused a second live key by the database, so only a rotation can add one", async () => {
    // On the real table, in a transaction that is rolled back.
    const client = await migrator.connect();
    const add = (expires: string | null) =>
      client.query(
        `insert into jwks (id, public_key, private_key, created_at, expires_at)
         values ($1, 'p', 'k', now(), $2)`,
        [randomUUID(), expires],
      );
    try {
      await client.query("begin");
      // Whether or not a live key is already there, the next one is the second.
      await client.query("savepoint first");
      const first = await add(null).then(
        () => null,
        (error: unknown) => error,
      );
      if (first !== null) await client.query("rollback to savepoint first");
      await expect(add(null)).rejects.toMatchObject({
        code: "23505",
        constraint: "jwks_one_live_key",
      });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("allows any number of retired keys beside the live one", async () => {
    const { pool, keys } = await emptyJwks();
    const add = (expires: string | null) =>
      pool.query(
        `insert into jwks (id, public_key, private_key, created_at, expires_at)
         values ($1, 'p', 'k', now(), $2)`,
        [randomUUID(), expires],
      );
    await add(null);
    await add("2020-01-01T00:00:00Z");
    await add("2020-01-02T00:00:00Z");
    expect(await keys()).toHaveLength(3);
  });
});

describe("migration 0013", () => {
  /** The migration's checking statement, the one before the index. */
  const check = readFileSync(
    new URL("../../drizzle/0013_jwks_one_live_key.sql", import.meta.url),
    "utf8",
  )
    .split("--> statement-breakpoint")
    .find((statement) => /\bDO\b/.test(statement));

  /** The statement run on a copy of jwks (without its index) holding these keys. */
  async function checkOn(expiries: (string | null)[]) {
    if (check === undefined) throw new Error("0013 has no DO block");
    const client = await migrator.connect();
    try {
      await client.query("drop schema if exists jwks_migration_test cascade");
      await client.query("create schema jwks_migration_test");
      await client.query(
        "create table jwks_migration_test.jwks (like public.jwks including defaults)",
      );
      for (const expires of expiries)
        await client.query(
          `insert into jwks_migration_test.jwks
             (id, public_key, private_key, created_at, expires_at)
           values ($1, 'p', 'k', now(), $2)`,
          [randomUUID(), expires],
        );
      await client.query("set search_path = jwks_migration_test");
      await client.query(check);
    } finally {
      await client.query("reset search_path");
      client.release();
    }
  }

  it("refuses to run over two live keys, and says how to start again", async () => {
    await expect(checkOn([null, null])).rejects.toThrow(
      /db:test:down[\s\S]*mb dev reset/,
    );
    await expect(checkOn([null, null, "2020-01-01T00:00:00Z"])).rejects.toThrow(
      /more than one/i,
    );
  });

  it("runs over no key, one live key, and any number of retired ones", async () => {
    await checkOn([]);
    await checkOn([null]);
    await checkOn([null, "2020-01-01T00:00:00Z", "2020-01-02T00:00:00Z"]);
    await checkOn(["2020-01-01T00:00:00Z", "2020-01-02T00:00:00Z"]);
  });
});
