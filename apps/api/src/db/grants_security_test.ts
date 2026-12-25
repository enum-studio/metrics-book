import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { parse } from "yaml";
import roleSchema from "../../../cli/src/metrics_book/schemas/assignments.schema.json" with { type: "json" };
import { validReportPath } from "../access/report-catalog.js";
import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  type Role,
  ROLES,
  roleUrl,
  superuserUrl,
} from "../../test/database.js";

const pools = new Map(
  ROLES.map((role) => [role, new pg.Pool({ connectionString: roleUrl(role) })]),
);
afterAll(() => Promise.all([...pools.values()].map((pool) => pool.end())));

/** Runs as one role inside a transaction that is always rolled back, so nothing a test writes stays. */
async function asRole<T>(
  role: Role,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const pool = pools.get(role);
  if (pool === undefined) throw new Error(`no pool for ${role}`);
  const client = await pool.connect();
  try {
    await client.query("begin");
    return await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

const INSUFFICIENT_PRIVILEGE = { code: "42501" };
const CHECK_VIOLATION = "23514";

const INSERT_RUN =
  "insert into run (job, trigger, git_sha, status) values ($1, $2, $3, $4) returning id";
const INSERT_RUN_STEP = `insert into run_step (run_id, name, kind, started_at, wall_ms, status)
  values ($1, $2, $3, now(), 12, $4) returning id`;
const INSERT_JOB_REQUEST =
  "insert into job_request (job, requested_by) values ('ops_disk', 'test') returning id";

it.each(["report_preview", "page_preview"])(
  "gives %s exactly the jobs writer and api reader grants",
  async (table) => {
    await asRole("migrator", async (session) => {
      const rights = await session.query(
        `select role, privilege from unnest(array['api_rw','jobs_rw','audit_writer','backup_reader']) role cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege where has_table_privilege(role,$1,privilege) or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES') then has_any_column_privilege(role,$1,privilege) else false end order by role, privilege`,
        [table],
      );
      expect(rights.rows).toEqual([
        { role: "api_rw", privilege: "SELECT" },
        { role: "backup_reader", privilege: "MAINTAIN" },
        ...["DELETE", "INSERT", "SELECT", "UPDATE"].map((privilege) => ({
          role: "jobs_rw",
          privilege,
        })),
      ]);
    });
  },
);

it("lets the jobs replace the map tile set, the api read it and no one change a tile", async () => {
  await asRole("migrator", async (session) => {
    const rights = async (table: string) =>
      (
        await session.query<{ right: string }>(
          `select role || ' ' || privilege as right
             from unnest(array['api_rw','jobs_rw','audit_writer','backup_reader','access_owner']) role
             cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
             where has_table_privilege(role,$1,privilege) order by 1`,
          [table],
        )
      ).rows.map((row) => row.right);
    expect(await rights("map_tile")).toEqual([
      "api_rw SELECT",
      "backup_reader MAINTAIN",
      "jobs_rw INSERT",
    ]);
    expect(await rights("map_tile_set")).toEqual([
      "api_rw SELECT",
      "backup_reader MAINTAIN",
      "jobs_rw DELETE",
      "jobs_rw INSERT",
      "jobs_rw SELECT",
    ]);
    const columns = await session.query<{ name: string }>(
      `select attname as name from pg_attribute
        where attrelid = 'public.map_tile_set'::regclass and attnum > 0
          and has_column_privilege('jobs_rw', attrelid, attnum, 'update')
        order by 1`,
    );
    expect(columns.rows.map((row) => row.name)).toEqual([
      "fetched_at",
      "names",
      "places_digest",
      "run_id",
    ]);
  });
});

it("holds one map tile set, its tiles in range, gzip and at most 1 MiB", async () => {
  await asRole("jobs_rw", async (session) => {
    const run = await session.query<{ id: string }>(INSERT_RUN, [
      "map_tiles",
      "manual",
      "sample",
      "passed",
    ]);
    const version = "a".repeat(64);
    // A refused statement aborts the transaction, so each runs in a savepoint.
    const refusal = async (attempt: () => Promise<unknown>) => {
      await session.query("savepoint attempt");
      const error: unknown = await attempt().then(
        () => null,
        (caught: unknown) => caught,
      );
      await session.query("rollback to savepoint attempt");
      return error;
    };
    const insertSet = (
      value: string,
      { areas = "[]", build = "20261214" } = {},
    ) =>
      session.query(
        "insert into map_tile_set(version,places_digest,build,areas,names,tiles,bytes,run_id) values($1,$2,$3,$4,'[]',1,20,$5)",
        [value, "b".repeat(64), build, areas, run.rows[0]?.id],
      );
    const gzip = Buffer.from("1f8b0800", "hex");
    const insertTile = (z: number, x: number, y: number, data = gzip) =>
      session.query(
        "insert into map_tile(version,z,x,y,data) values($1,$2,$3,$4,$5)",
        [version, z, x, y, data],
      );
    const code = CHECK_VIOLATION;
    for (const refused of [
      () => insertSet("../x"),
      () => insertSet("A".repeat(64)),
      () => insertSet(version, { areas: "{}" }),
      () => insertSet(version, { build: "2026-12" }),
    ])
      expect(await refusal(refused)).toMatchObject({ code });
    await insertSet(version);
    expect(await refusal(() => insertSet("c".repeat(64)))).toMatchObject({
      code: "23505",
      constraint: "map_tile_set_one_uidx",
    });
    await insertTile(15, 32767, 0);
    for (const refused of [
      () => insertTile(16, 0, 0),
      () => insertTile(-1, 0, 0),
      () => insertTile(3, 8, 0),
      () => insertTile(3, 0, -1),
      () => insertTile(3, 0, 0, Buffer.alloc(0)),
      () => insertTile(3, 0, 0, Buffer.from("<html>")),
      () => insertTile(3, 0, 0, Buffer.concat([gzip, Buffer.alloc(1024 ** 2)])),
    ])
      expect(await refusal(refused)).toMatchObject({ code });
    await session.query("delete from map_tile_set");
    await insertSet(version);
    // The old set's tiles went with it: the same place is free again.
    await insertTile(15, 32767, 0);
  });
});

it("constrains preview themes, size, identity and run references in Postgres", async () => {
  await asRole("jobs_rw", async (session) => {
    const run = await session.query<{ id: string }>(INSERT_RUN, [
      "report_previews",
      "manual",
      "sample",
      "passed",
    ]);
    const id: unknown = run.rows[0]?.id;
    await session.query(INSERT_RUN_STEP, [id, "preview", "preview", "passed"]);
    const insert =
      "insert into report_preview (report_path,role,theme,png,sha256,rendered_at,run_id) values ('test.html','viewer',$1,$2,$4,now(),$3)";
    const png = (size: number) => {
      const bytes = Buffer.alloc(size);
      Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
      return bytes;
    };
    const digest = (bytes: Buffer) =>
      createHash("sha256").update(bytes).digest("hex");
    const full = png(5 * 1024 * 1024);
    await session.query(insert, ["light", full, id, digest(full)]);
    for (const [theme, size, runId, code] of [
      ["system", 8, id, "23514"],
      ["dark", 5 * 1024 * 1024 + 1, id, "23514"],
      ["light", 8, id, "23505"],
      ["dark", 8, "00000000-0000-0000-0000-000000000000", "23503"],
    ] as const)
      expect(
        await refused(session, insert, [
          theme,
          png(size),
          runId,
          digest(png(size)),
        ]),
      ).toMatchObject({ code });
  });
});

it("refuses invalid preview rows and leaves a good row intact after a refused upsert", async () => {
  await asRole("jobs_rw", async (session) => {
    const run = await session.query<{ id: string }>(INSERT_RUN, [
      "report_previews",
      "manual",
      "sample",
      "passed",
    ]);
    const bytes = Buffer.from("89504e470d0a1a0a", "hex");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const now = new Date();
    const insert =
      "insert into report_preview (report_path,role,theme,png,sha256,rendered_at,run_id) values ($1,$2,'light',$3,$4,$5,$6) on conflict (report_path,role,theme) do update set png = excluded.png, sha256 = excluded.sha256, rendered_at = excluded.rendered_at";
    const good = [
      "constraints.html",
      "viewer",
      bytes,
      sha,
      now,
      run.rows[0]?.id,
    ];
    await session.query(insert, good);
    for (const [field, value] of [
      [0, ""],
      [0, "/absolute.html"],
      [0, "../../etc/passwd"],
      [0, "a/../b.html"],
      [0, "x.txt"],
      [1, ""],
      [1, "a b;x"],
      [1, "a\tb"],
      [1, "a\u00a0b"],
      [1, "a\x01b"],
      [1, "a;b"],
      [1, "../x"],
      [1, "ADMIN"],
      [2, Buffer.alloc(0)],
      [2, Buffer.from("not a PNG")],
      [3, ""],
      [3, sha.toUpperCase()],
      [3, "z".repeat(64)],
      [4, new Date(Date.now() + 2 * 60 * 60 * 1000)],
      [4, "-infinity"],
      [4, "0001-01-01 BC"],
    ] as const) {
      const values = [...good];
      values[field] = value;
      expect(
        await refused(session, insert, values),
        `field ${String(field)}: ${String(value)}`,
      ).toMatchObject({ code: "23514" });
      expect(
        (
          await session.query(
            "select png, sha256 from report_preview where report_path = 'constraints.html' and role = 'viewer' and theme = 'light'",
          )
        ).rows,
      ).toEqual([{ png: bytes, sha256: sha }]);
    }
  });
});

it("jobs_rw cannot plant an invalid completed explain body", async () => {
  await expect(
    asRole("jobs_rw", async (session) => {
      const run = (
        await session.query<{ id: string }>(
          "insert into run(job,trigger,git_sha,status) values('ops_explain','manual','test','passed') returning id",
        )
      ).rows[0];
      if (!run) throw new Error("missing run");
      await session.query(
        "insert into job_request(job,args,requested_by,run_id) values('ops_explain','{}','test',$1)",
        [run.id],
      );
    }),
  ).rejects.toMatchObject({
    code: CHECK_VIOLATION,
    constraint: "job_request_ops_args_check",
  });
});

it.each(["api_rw", "jobs_rw"] as const)(
  "%s cannot assert the migration-only legacy marker",
  async (role) => {
    await expect(
      asRole(role, (session) =>
        session.query(
          "insert into job_request(job,requested_by,legacy_closed) values('ops_disk','test',true)",
        ),
      ),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  },
);

describe("api_rw", () => {
  it.each([
    "insert into job_request(job,requested_by,requested_at) values('rollback','test',now())",
    "insert into job_request(job,requested_by,taken_at) values('rollback','test',now())",
    "insert into job_request(job,requested_by,run_id) values('rollback','test',null)",
    "insert into job_request(job,requested_by,completed_at) values('rollback','test',now())",
  ])("cannot supply runner-owned queue columns: %s", async (statement) => {
    await expect(
      asRole("api_rw", (session) => session.query(statement)),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it("jobs_rw cannot mark a request taken without a run", async () => {
    await expect(
      asRole("jobs_rw", (session) =>
        session.query(
          "insert into job_request(job,requested_by,taken_at) values('rollback','test',now())",
        ),
      ),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "job_request_taken_run_check",
    });
  });

  it("cannot insert into run", async () => {
    await expect(
      asRole("api_rw", (session) =>
        session.query(INSERT_RUN, ["chain", "manual", "3b5aa24", "running"]),
      ),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it("can select run and run_step", async () => {
    await expect(
      asRole("api_rw", (session) => session.query("select count(*) from run")),
    ).resolves.toBeDefined();
    await expect(
      asRole("api_rw", (session) =>
        session.query("select count(*) from run_step"),
      ),
    ).resolves.toBeDefined();
  });

  it("can insert and select job_request, and cannot update it or write a run step", async () => {
    const { rows } = await asRole("api_rw", async (session) => {
      const inserted = await session.query<{ id: string }>(INSERT_JOB_REQUEST);
      return session.query("select job from job_request where id = $1", [
        inserted.rows[0]?.id,
      ]);
    });
    expect(rows).toEqual([{ job: "ops_disk" }]);
    await expect(
      asRole("api_rw", (session) =>
        session.query(
          "insert into job_request (job, requested_by) values ('chain', 'test')",
        ),
      ),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "job_request_api_enqueue_check",
    });
    await expect(
      asRole("api_rw", (session) =>
        session.query("update job_request set taken_at = now()"),
      ),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    await expect(
      asRole("api_rw", (session) => session.query("delete from job_request")),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });
});

// Better Auth's tables, one statement each, written out: semgrep refuses SQL
// text built from a variable. "user" is quoted: bare, it is Postgres's
// current_user.
const COUNT_AUTH_TABLES = [
  'select count(*) from "user"',
  "select count(*) from session",
  "select count(*) from account",
  "select count(*) from verification",
  "select count(*) from rate_limit",
] as const;
const INSERT_USER = `insert into "user" (id, name, email, provider, updated_at)
  values ('grants-test-user', 'Someone', 'someone@grants-test.example.com', 'dev', now())`;

it("defaults theme to system, permits api updates and refuses invalid themes in Postgres", async () => {
  await asRole("api_rw", async (session) => {
    await session.query(INSERT_USER);
    expect(
      (
        await session.query(
          `select theme from "user" where id = 'grants-test-user'`,
        )
      ).rows,
    ).toEqual([{ theme: "system" }]);
    for (const theme of ["light", "dark", "system"]) {
      expect(
        (
          await session.query(
            `update "user" set theme = $1 where id = 'grants-test-user' returning theme`,
            [theme],
          )
        ).rows,
      ).toEqual([{ theme }]);
    }
  });
  for (const [theme, code] of [
    ["sepia", "23514"],
    [null, "23502"],
  ]) {
    await expect(
      asRole("api_rw", async (session) => {
        await session.query(INSERT_USER);
        await session.query(
          `update "user" set theme = $1 where id = 'grants-test-user'`,
          [theme],
        );
      }),
    ).rejects.toMatchObject({ code });
  }
});

it("lets api_rw insert and update theme_chosen and gives no role a privilege on it that theme lacks", async () => {
  await asRole("api_rw", async (session) => {
    await session.query(INSERT_USER);
    expect(
      (
        await session.query(
          `select theme_chosen from "user" where id = 'grants-test-user'`,
        )
      ).rows,
    ).toEqual([{ theme_chosen: false }]);
    expect(
      (
        await session.query(
          `update "user" set theme_chosen = true where id = 'grants-test-user' returning theme_chosen`,
        )
      ).rows,
    ).toEqual([{ theme_chosen: true }]);
    await session.query(
      `insert into "user" (id, name, email, provider, updated_at, theme_chosen)
        values ('grants-test-chosen', 'Other', 'other@grants-test.example.com', 'dev', now(), true)`,
    );
  });
  await expect(
    asRole("api_rw", async (session) => {
      await session.query(INSERT_USER);
      await session.query(
        `update "user" set theme_chosen = null where id = 'grants-test-user'`,
      );
    }),
  ).rejects.toMatchObject({ code: "23502" });
  const { rows } = await asRole("api_rw", (session) =>
    session.query(
      `select role, privilege from unnest(array['api_rw','jobs_rw','audit_writer','backup_reader']) role
        cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) privilege
        where has_column_privilege(role, 'public."user"', 'theme_chosen', privilege)
          is distinct from has_column_privilege(role, 'public."user"', 'theme', privilege)`,
    ),
  );
  expect(rows).toEqual([]);
  expect(
    (
      await asRole("api_rw", (session) =>
        session.query(
          `select privilege from unnest(array['DELETE','TRUNCATE','REFERENCES','TRIGGER']) privilege
            where has_table_privilege('api_rw', 'public."user"', privilege)`,
        ),
      )
    ).rows,
  ).toEqual([]);
});

describe("api_rw on Better Auth's tables", () => {
  it("can make, read and update a person and an account, and delete neither", async () => {
    const { rows } = await asRole("api_rw", async (session) => {
      await session.query(INSERT_USER);
      await session.query(
        `update "user" set name = 'Someone Else' where id = 'grants-test-user'`,
      );
      return session.query(
        `select name from "user" where id = 'grants-test-user'`,
      );
    });
    expect(rows).toEqual([{ name: "Someone Else" }]);
    for (const statement of [
      `delete from "user" where id = 'none'`,
      "delete from account where id = 'none'",
    ])
      await expect(
        asRole("api_rw", (session) => session.query(statement)),
        statement,
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it("refuses session ID updates while allowing mutable session fields and other auth writes", async () => {
    const remaining = await asRole("api_rw", async (session) => {
      await session.query(INSERT_USER);
      await session.query(`insert into session (id, expires_at, token, updated_at, user_id)
        values ('s', now(), 'token', now(), 'grants-test-user')`);
      await session.query(`insert into account (id, account_id, provider_id, user_id, updated_at)
        values ('a', 'someone', 'google', 'grants-test-user', now())`);
      await session.query(`insert into verification (id, identifier, value, expires_at)
        values ('v', 'someone', 'code', now())`);
      await session.query(`insert into rate_limit (id, key, count, last_request)
        values ('r', 'grants-test|/sign-in', 1, 0)`);
      expect(
        await refused(session, "update session set id = id where id = $1", [
          "s",
        ]),
      ).toMatchObject(INSUFFICIENT_PRIVILEGE);
      // Each row by its id, so no row another test holds is locked.
      const counts: unknown[] = [];
      for (const [update, remove, count, id] of [
        [
          "update session set expires_at=expires_at,updated_at=now(),ip_address='127.0.0.1',user_agent='test' where id=$1",
          "delete from session where id = $1",
          "select count(*) from session where id = $1",
          "s",
        ],
        [
          "update verification set id = id where id = $1",
          "delete from verification where id = $1",
          "select count(*) from verification where id = $1",
          "v",
        ],
        [
          "update rate_limit set id = id where id = $1",
          "delete from rate_limit where id = $1",
          "select count(*) from rate_limit where id = $1",
          "r",
        ],
      ] as const) {
        await session.query(update, [id]);
        await session.query(remove, [id]);
        const { rows } = await session.query(count, [id]);
        counts.push(rows[0]);
      }
      await session.query("update account set scope = 'openid' where id = 'a'");
      return counts;
    });
    expect(remaining).toEqual(Array(3).fill({ count: "0" }));
  });

  it.each(["jobs_rw", "audit_writer"] as const)(
    "leaves %s nothing on them",
    async (role) => {
      for (const statement of COUNT_AUTH_TABLES) {
        await expect(
          asRole(role, (session) => session.query(statement)),
          statement,
        ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
      }
    },
  );
});

// The OAuth provider's tables, and what api_rw holds on each: only what the
// routes served need (routes.ts). A consent is deleted only by revoking a
// connection (src/services/connections.ts), which also ends its tokens and
// pending codes and writes an oauth_revocation row in one transaction
// (better-auth#11317 and #11318).
const OAUTH_GRANTS: Record<string, string[]> = {
  jwks: ["INSERT", "SELECT"],
  oauth_resource: ["INSERT", "SELECT"],
  oauth_client: ["INSERT", "SELECT", "UPDATE"],
  oauth_consent: ["DELETE", "INSERT", "SELECT", "UPDATE"],
  // Read by every request a token makes. Its insert is granted by column, which
  // has_table_privilege does not report; nothing is updated or deleted.
  oauth_revocation: ["SELECT"],
  oauth_client_resource: ["DELETE", "INSERT", "SELECT"],
  oauth_client_assertion: ["DELETE", "INSERT", "SELECT"],
  // A key is added, and revoked by update (revoked_at alone, below), never deleted
  // (src/services/service-account-keys.ts). Its insert and update are granted
  // by column, which has_table_privilege does not report: created_at is the
  // database's clock, never the caller's (see "the columns a caller may write").
  service_account_key: ["SELECT"],
  service_account: ["SELECT"],
  service_account_api_key: ["SELECT"],
  oauth_access_token: ["DELETE", "INSERT", "SELECT", "UPDATE"],
  oauth_refresh_token: ["DELETE", "INSERT", "SELECT", "UPDATE"],
  device_code: ["DELETE", "INSERT", "SELECT", "UPDATE"],
};
const PRIVILEGES = [
  ...["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"],
  ...["REFERENCES", "TRIGGER"],
];
const HELD = `select privilege from unnest($2::text[]) as privilege
  where has_table_privilege($3, $1, privilege) order by privilege`;

describe("the roles on the OAuth provider's tables", () => {
  it.each(Object.entries(OAUTH_GRANTS))(
    "gives api_rw %s: %j",
    async (table, allowed) => {
      const { rows } = await asRole("migrator", (session) =>
        session.query<{ privilege: string }>(HELD, [
          table,
          PRIVILEGES,
          "api_rw",
        ]),
      );
      expect(rows.map((row) => row.privilege)).toEqual(allowed);
    },
  );

  it("leaves the other roles nothing on them", async () => {
    const held = await asRole("migrator", async (session) => {
      const found: string[] = [];
      for (const role of ["jobs_rw", "audit_writer"]) {
        for (const table of Object.keys(OAUTH_GRANTS)) {
          const { rows } = await session.query<{ privilege: string }>(HELD, [
            table,
            PRIVILEGES,
            role,
          ]);
          found.push(...rows.map((row) => `${role} ${table} ${row.privilege}`));
        }
      }
      return found;
    });
    expect(held).toEqual([]);
  });

  it("refuses api_rw a client that skips consent", async () => {
    await expect(
      asRole("api_rw", (session) =>
        session.query(
          `insert into oauth_client (id, client_id, redirect_uris, skip_consent)
           values ('grants-test-client', 'grants-test-client', '{}', true)`,
        ),
      ),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
  it.each([
    ["another client", "grants-test-client", "none", null],
    ["mb-cli with a secret", "mb-cli", "client_secret_post", "digest"],
  ])(
    "refuses the device grant to %s (oauth_client_device_grant_check)",
    async (_, clientId, method, secret) => {
      await expect(
        asRole("api_rw", (session) =>
          session.query(
            `insert into oauth_client (id, client_id, redirect_uris, grant_types,
               token_endpoint_auth_method, client_secret)
             values ($1, $1, '{}', $2, $3, $4)`,
            [clientId, [DEVICE_GRANT], method, secret],
          ),
        ),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "oauth_client_device_grant_check",
      });
    },
  );

  it.each([
    ["device_code_approved_check", "approved", "grants-test-user", "BCDFGHJK"],
    ["device_code_status_check", "claimed", null, "BCDFGHJK"],
    ["device_code_user_code_check", "pending", null, "ABCD1234"],
  ])("refuses a device code through %s", async (constraint, ...values) => {
    await expect(
      asRole("api_rw", async (session) => {
        await session.query(INSERT_USER);
        return session.query(
          `insert into device_code (id, device_code, expires_at, status,
             user_id, user_code)
           values ('grants-test-code', 'digest', now(), $1, $2, $3)`,
          values,
        );
      }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });

  it.each([
    ["an ordinary client", "grants-test-client", "none", "client_credentials"],
    [
      "a service account named otherwise",
      "sa:Bad-Name",
      "private_key_jwt",
      "client_credentials",
    ],
    [
      "a confidential client that is not one",
      "grants-test-client",
      "private_key_jwt",
      "client_credentials",
    ],
    [
      "a service account with another grant",
      "sa:grants_test",
      "private_key_jwt",
      "authorization_code",
    ],
  ])(
    "refuses %s the client_credentials grant (oauth_client_service_account_check)",
    async (_, clientId, method, grant) => {
      await expect(
        asRole("api_rw", (session) =>
          session.query(
            `insert into oauth_client (id, client_id, redirect_uris, grant_types,
               token_endpoint_auth_method, client_discovery_id)
             values ($1, $1, '{}', $2, $3, 'service_account')`,
            [clientId, [grant], method],
          ),
        ),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "oauth_client_service_account_check",
      });
    },
  );
});

describe("service_account_key", () => {
  const CLIENT = `insert into oauth_client (id, client_id, redirect_uris, grant_types,
    token_endpoint_auth_method, client_discovery_id)
    values ('sa:grants_test', 'sa:grants_test', '{}', '{client_credentials}',
      'private_key_jwt', 'service_account')`;
  const KEY = `insert into service_account_key (client_id, kid, slot, public_jwk, created_by)
    values ('sa:grants_test', $1, $2, $3, 'test')`;
  const jwk = (kid: string, extra = {}) => ({
    kty: "OKP",
    crv: "Ed25519",
    x: "abc",
    kid,
    ...extra,
  });

  it.each([
    [
      "a private member",
      jwk("k1", { d: "secret" }),
      "service_account_key_public_check",
    ],
    [
      "a symmetric key",
      { kty: "oct", kid: "k1", k: "secret" },
      "service_account_key_public_check",
    ],
    [
      "an RSA key",
      { kty: "RSA", n: "abc", e: "AQAB", kid: "k1" },
      "service_account_key_public_check",
    ],
    [
      "a kid the key does not carry",
      jwk("other"),
      "service_account_key_kid_check",
    ],
  ])("refuses %s", async (_, key, constraint) => {
    await expect(
      asRole("api_rw", async (session) => {
        await session.query(CLIENT);
        return session.query(KEY, ["k1", 1, key]);
      }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });

  it("lets api_rw update revoked_at and last_used_at only, and a revoked key stays revoked", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(CLIENT);
      await session.query(KEY, ["k1", 1, jwk("k1")]);
      const refused = async (statement: string) => {
        await session.query("savepoint attempt");
        const error: unknown = await session.query(statement).then(
          () => null,
          (caught: unknown) => caught,
        );
        await session.query("rollback to savepoint attempt");
        return error;
      };
      for (const column of [
        "public_jwk",
        "kid",
        "slot",
        "client_id",
        "created_at",
      ])
        expect(
          await refused(`update service_account_key set ${column} = ${column}`),
          column,
        ).toMatchObject(INSUFFICIENT_PRIVILEGE);
      expect(
        await refused("update service_account_key set created_by = created_by"),
      ).toMatchObject(INSUFFICIENT_PRIVILEGE);
      await session.query(
        "update service_account_key set last_used_at = now() where kid = 'k1'",
      );
      expect(
        (
          await session.query<{ used: boolean }>(
            "select last_used_at is not null as used from service_account_key where kid = 'k1'",
          )
        ).rows,
      ).toEqual([{ used: true }]);
      expect(await refused("delete from service_account_key")).toMatchObject(
        INSUFFICIENT_PRIVILEGE,
      );
      await session.query(
        "update service_account_key set revoked_at = now() where kid = 'k1'",
      );
      // Un-revoking, and moving the date of the revoke, are refused by the trigger.
      for (const statement of [
        "update service_account_key set revoked_at = null",
        "update service_account_key set revoked_at = now() + interval '1 day'",
      ])
        expect(await refused(statement), statement).toMatchObject({
          code: CHECK_VIOLATION,
          constraint: "service_account_key_stays_revoked",
        });
      // Revoking again, with the same time, changes nothing and is allowed.
      await session.query(
        "update service_account_key set revoked_at = revoked_at",
      );
    });
  });

  it("holds at most two live keys, and gives a revoked key's slot back", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(CLIENT);
      await session.query(KEY, ["k1", 1, jwk("k1")]);
      await session.query(KEY, ["k2", 2, jwk("k2")]);
      // A refused statement aborts the transaction, so each is tried inside a savepoint.
      const refused = async (kid: string, slot: number) => {
        await session.query("savepoint attempt");
        const error: unknown = await session
          .query(KEY, [kid, slot, jwk(kid)])
          .then(
            () => null,
            (caught: unknown) => caught,
          );
        await session.query("rollback to savepoint attempt");
        return error;
      };
      expect(await refused("k3", 1)).toMatchObject({
        code: "23505",
        constraint: "service_account_key_live_slot_uidx",
      });
      expect(await refused("k3", 3)).toMatchObject({
        constraint: "service_account_key_slot_check",
      });
      await session.query(
        "update service_account_key set revoked_at = now() where kid = 'k1'",
      );
      await session.query(KEY, ["k3", 1, jwk("k3")]);
      // A kid is never used twice, revoked or not (slot 2 is free: k2 is revoked too).
      await session.query(
        "update service_account_key set revoked_at = now() where kid = 'k2'",
      );
      expect(await refused("k1", 2)).toMatchObject({
        constraint: "service_account_key_kid_uidx",
      });
    });
  });
});

describe("service_account_api_key", () => {
  const ACCOUNT =
    "insert into service_account (name, api_keys_allowed) values ('grants_test', true)";
  const KEY = `insert into service_account_api_key (account, slot, key_digest, created_by, expires_at)
    values ('grants_test', $3::smallint, $1, 'test', now() + $2::interval)`;
  const DIGEST = "a".repeat(64);

  /** A refused statement aborts the transaction, so each is tried inside a savepoint. */
  async function refused(
    session: pg.PoolClient,
    statement: string,
    values: unknown[] = [],
  ) {
    await session.query("savepoint attempt");
    const error: unknown = await session.query(statement, values).then(
      () => null,
      (caught: unknown) => caught,
    );
    await session.query("rollback to savepoint attempt");
    return error;
  }

  it("refuses a key that lives over 90 days, or ends before it began, and a digest that is not a SHA-256", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(ACCOUNT);
      await session.query(KEY, [DIGEST, "90 days", 1]);
      expect(
        await refused(session, KEY, ["b".repeat(64), "91 days", 1]),
      ).toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "service_account_api_key_expiry_check",
      });
      expect(
        await refused(session, KEY, ["c".repeat(64), "-1 day", 1]),
      ).toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "service_account_api_key_expiry_check",
      });
      for (const digest of ["mb_sk_notadigest", "A".repeat(64), "a".repeat(63)])
        expect(
          await refused(session, KEY, [digest, "1 day", 1]),
          digest,
        ).toMatchObject({
          code: CHECK_VIOLATION,
          constraint: "service_account_api_key_digest_check",
        });
      expect(await refused(session, KEY, [DIGEST, "1 day", 1])).toMatchObject({
        code: "23505",
      });
    });
  });

  it("holds at most two live keys, and gives a revoked key's slot back", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(ACCOUNT);
      await session.query(KEY, ["1".repeat(64), "1 day", 1]);
      await session.query(KEY, ["2".repeat(64), "1 day", 2]);
      expect(
        await refused(session, KEY, ["3".repeat(64), "1 day", 1]),
      ).toMatchObject({
        code: "23505",
        constraint: "service_account_api_key_live_slot_uidx",
      });
      expect(
        await refused(session, KEY, ["3".repeat(64), "1 day", 3]),
      ).toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "service_account_api_key_slot_check",
      });
      await session.query(
        "update service_account_api_key set revoked_at = now() where key_digest = $1",
        ["1".repeat(64)],
      );
      await session.query(KEY, ["3".repeat(64), "1 day", 1]);
    });
  });

  it("lets api_rw update revoked_at and last_used_at and no other column, and delete nothing", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(ACCOUNT);
      await session.query(KEY, [DIGEST, "30 days", 1]);
      for (const column of [
        "account",
        "slot",
        "key_digest",
        "created_by",
        "created_at",
        "expires_at",
        "id",
      ])
        expect(
          await refused(
            session,
            `update service_account_api_key set ${column} = ${column}`,
          ),
          column,
        ).toMatchObject(INSUFFICIENT_PRIVILEGE);
      for (const statement of [
        "delete from service_account_api_key",
        "delete from service_account",
        "truncate service_account_api_key",
      ])
        expect(await refused(session, statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
      await session.query(
        "update service_account_api_key set last_used_at = now() where account = 'grants_test'",
      );
      await session.query(
        "update service_account_api_key set revoked_at = now() where account = 'grants_test'",
      );
    });
  });

  it("keeps a revoked key revoked: revoked_at never goes back to null or moves", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(ACCOUNT);
      await session.query(KEY, [DIGEST, "30 days", 1]);
      await session.query(
        "update service_account_api_key set revoked_at = now() where account = 'grants_test'",
      );
      for (const statement of [
        "update service_account_api_key set revoked_at = null where account = 'grants_test'",
        "update service_account_api_key set revoked_at = now() + interval '1 day' where account = 'grants_test'",
      ])
        expect(await refused(session, statement), statement).toMatchObject({
          code: CHECK_VIOLATION,
          constraint: "service_account_api_key_stays_revoked",
        });
      // Stamping a use of a revoked key, and revoking it again, change nothing that matters.
      await session.query(
        "update service_account_api_key set last_used_at = now() where account = 'grants_test'",
      );
      await session.query(
        "update service_account_api_key set revoked_at = revoked_at where account = 'grants_test'",
      );
    });
  });

  it("takes a key only for an account that is allowed API keys", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(ACCOUNT);
      await session.query(
        "update service_account set api_keys_allowed = false where name = 'grants_test'",
      );
      expect(await refused(session, KEY, [DIGEST, "1 day", 1])).toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "service_account_api_key_account_allowed",
      });
      await session.query(
        "update service_account set api_keys_allowed = true where name = 'grants_test'",
      );
      await session.query(KEY, [DIGEST, "1 day", 1]);
      expect(
        await refused(session, "update service_account set name = 'other'"),
      ).toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });
});

describe("oauth_revocation", () => {
  const CLIENT = `insert into oauth_client (id, client_id, redirect_uris)
    values ('grants-rev-client', 'grants-rev-client', '{}')`;
  const INSERT = (extra = "", value = "") =>
    `insert into oauth_revocation (user_id, client_id, session_id${extra})
     values ('grants-test-user', 'grants-rev-client', 'a-session'${value})`;

  it("lets api_rw insert user, client and session, and the database sets revoked_at", async () => {
    const { rows } = await asRole("api_rw", async (session) => {
      await session.query(INSERT_USER);
      await session.query(CLIENT);
      await session.query(INSERT());
      return session.query<{ moment: boolean }>(
        `select revoked_at >= now() - interval '1 minute' and revoked_at <= clock_timestamp() as moment
         from oauth_revocation where client_id = 'grants-rev-client'`,
      );
    });
    expect(rows).toEqual([{ moment: true }]);
  });

  it("refuses api_rw a revoked_at of its own, and any update or delete of a row", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(INSERT_USER);
      await session.query(CLIENT);
      await session.query(INSERT());
      const refused = async (statement: string) => {
        await session.query("savepoint attempt");
        try {
          await session.query(statement);
        } catch (error) {
          await session.query("rollback to savepoint attempt");
          return error;
        }
        return undefined;
      };
      for (const statement of [
        INSERT(", revoked_at", ", now() - interval '2 hours'"),
        "update oauth_revocation set revoked_at = now() - interval '2 hours'",
        "update oauth_revocation set session_id = null",
        "delete from oauth_revocation",
        "truncate oauth_revocation",
      ])
        expect(await refused(statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
    });
  });

  it("answers the lookup every token makes from its index, by person, client and time", async () => {
    const { rows } = await asRole("migrator", async (session) => {
      await session.query("set local enable_seqscan = off");
      return session.query<{ "QUERY PLAN": string }>(
        `explain select 1 from oauth_revocation
         where user_id = 'u' and client_id = 'c'
           and (session_id is null or session_id = 's') and revoked_at >= now()`,
      );
    });
    expect(rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "oauth_revocation_lookup_idx",
    );
  });

  it("lets api_rw delete a consent, so a revoke can end it", async () => {
    await expect(
      asRole("api_rw", (session) =>
        session.query("delete from oauth_consent where false"),
      ),
    ).resolves.toBeDefined();
  });
});

describe("the columns a caller may write", () => {
  const CLIENT = `insert into oauth_client (id, client_id, redirect_uris, grant_types,
    token_endpoint_auth_method, client_discovery_id)
    values ('sa:grants_cols', 'sa:grants_cols', '{}', '{client_credentials}',
      'private_key_jwt', 'service_account')`;
  const ACCOUNT =
    "insert into service_account (name, api_keys_allowed) values ('grants_cols', true)";
  const PAIR = (column: string, value: string) =>
    `insert into service_account_key (client_id, kid, slot, public_jwk, created_by, ${column})
     values ('sa:grants_cols', 'k1', 1, '{"kty":"OKP","crv":"Ed25519","x":"abc","kid":"k1"}', 'test', ${value})`;
  const API = (column: string, value: string) =>
    `insert into service_account_api_key (account, slot, key_digest, created_by, expires_at, ${column})
     values ('grants_cols', 1, repeat('d', 64), 'test', now() + interval '1 day', ${value})`;

  async function refused(session: pg.PoolClient, statement: string) {
    await session.query("savepoint attempt");
    const error: unknown = await session.query(statement).then(
      () => null,
      (caught: unknown) => caught,
    );
    await session.query("rollback to savepoint attempt");
    return error;
  }

  it("leaves created_at, revoked_at and last_used_at to the database: an insert naming one is refused", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(CLIENT);
      await session.query(ACCOUNT);
      // A key that says it was made in ten years would outlive the 90-day check
      // and max_key_age_days, which both measure from created_at.
      for (const statement of [
        PAIR("created_at", "now() + interval '10 years'"),
        PAIR("revoked_at", "null"),
        API("created_at", "now() + interval '10 years'"),
        API("revoked_at", "null"),
        API("last_used_at", "now()"),
      ])
        expect(await refused(session, statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
      // And the same insert without them is allowed.
      await session.query(
        `insert into service_account_key (client_id, kid, slot, public_jwk, created_by)
         values ('sa:grants_cols', 'k1', 1, '{"kty":"OKP","crv":"Ed25519","x":"abc","kid":"k1"}', 'test')`,
      );
      await session.query(
        `insert into service_account_api_key (account, slot, key_digest, created_by, expires_at)
         values ('grants_cols', 1, repeat('d', 64), 'test', now() + interval '1 day')`,
      );
    });
  });

  it("leaves enabled_at to the database: not insertable, not updatable, and set when the account is allowed again", async () => {
    await asRole("api_rw", async (session) => {
      await session.query(ACCOUNT);
      expect(
        await refused(
          session,
          "insert into service_account (name, api_keys_allowed, enabled_at) values ('grants_cols2', true, now() + interval '10 years')",
        ),
      ).toMatchObject(INSUFFICIENT_PRIVILEGE);
      expect(
        await refused(
          session,
          "update service_account set enabled_at = now() - interval '1 day'",
        ),
      ).toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
    await asRole("migrator", async (session) => {
      await session.query(
        "insert into service_account (name, api_keys_allowed, enabled_at) values ('grants_cols', true, now() - interval '9 days')",
      );
      // Allowed and still allowed: untouched.
      await session.query(
        "update service_account set api_keys_allowed = true where name = 'grants_cols'",
      );
      const held = await session.query<{ old: boolean }>(
        "select enabled_at < now() - interval '1 day' as old from service_account where name = 'grants_cols'",
      );
      expect(held.rows[0]?.old).toBe(true);
      // Off, then on again: the database stamps the moment.
      await session.query(
        "update service_account set api_keys_allowed = false where name = 'grants_cols'",
      );
      await session.query(
        "update service_account set api_keys_allowed = true where name = 'grants_cols'",
      );
      const again = await session.query<{ fresh: boolean }>(
        "select enabled_at = now() as fresh from service_account where name = 'grants_cols'",
      );
      expect(again.rows[0]?.fresh).toBe(true);
    });
  });
});

describe("jobs_rw", () => {
  it("can update only job request lifecycle columns", async () => {
    for (const statement of [
      "update job_request set job='rollback'",
      "update job_request set args='{}'",
      "update job_request set requested_by='forged'",
      "update job_request set trigger='manual'",
      "update job_request set requested_at=now()",
      "update job_request set completed_at=now()",
    ])
      await expect(
        asRole("jobs_rw", (session) => session.query(statement)),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    await asRole("jobs_rw", async (session) => {
      const columns = await session.query(
        "select attname from pg_attribute where attrelid='job_request'::regclass and attnum>0 and has_column_privilege(current_user,'job_request',attname,'UPDATE') order by attname",
      );
      expect(columns.rows).toEqual([
        { attname: "run_id" },
        { attname: "taken_at" },
      ]);
    });
  });
  it("can insert, update and select all three tables", async () => {
    const joined = await asRole("jobs_rw", async (session) => {
      const run = await session.query<{ id: string }>(INSERT_RUN, [
        "chain",
        "schedule",
        "3b5aa24",
        "running",
      ]);
      const runId = run.rows[0]?.id;
      const step = await session.query<{ id: string }>(INSERT_RUN_STEP, [
        runId,
        "orders",
        "dbt_model",
        "passed",
      ]);
      const request = await session.query<{ id: string }>(INSERT_JOB_REQUEST);
      await session.query(
        "update run set status = 'passed', finished_at = now() where id = $1",
        [runId],
      );
      await session.query("update run_step set rows = 42 where id = $1", [
        step.rows[0]?.id,
      ]);
      await session.query(
        "update job_request set taken_at = now(), run_id = $1 where id = $2",
        [runId, request.rows[0]?.id],
      );
      return session.query(
        `select run.status, run_step.rows, job_request.run_id = run.id as taken
         from run join run_step on run_step.run_id = run.id join job_request on job_request.run_id = run.id`,
      );
    });
    expect(joined.rows).toEqual([
      { status: "passed", rows: "42", taken: true },
    ]);
  });

  it("cannot delete a run", async () => {
    await expect(
      asRole("jobs_rw", (session) => session.query("delete from run")),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });
});

describe("the other roles", () => {
  it("gives audit_writer nothing on the run tables", async () => {
    for (const query of [
      "select count(*) from run",
      "select count(*) from run_step",
      "select count(*) from job_request",
    ]) {
      await expect(
        asRole("audit_writer", (session) => session.query(query)),
        query,
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    }
  });

  it("makes every role a login and none a superuser", async () => {
    const { rows } = await asRole("migrator", (session) =>
      session.query(
        "select rolname, rolcanlogin, rolsuper from pg_roles where rolname = any($1) order by rolname",
        [ROLES],
      ),
    );
    expect(rows).toEqual(
      [...ROLES]
        .sort()
        .map((rolname) => ({ rolname, rolcanlogin: true, rolsuper: false })),
    );
  });
});

const INSERT_AUDIT = `insert into audit_event (principal_kind, principal_id, via, request_id, action, resource_kind, resource_id, decision)
  values ($1, 'grants-test', $2, gen_random_uuid(), 'query', 'dataset', 'sales', $3)`;
const AUDIT_ROW = ["person", "cli", "allow"];

describe("query_rate", () => {
  it("has an index on window_start, so the sweep of old windows does not scan the table", async () => {
    const plan = await asRole("migrator", async (session) => {
      // Expiry is selective across many principals, as it is in a populated counter table.
      await session.query(
        "insert into query_rate(principal_kind,principal_id,window_start,count) select 'person','expiry-plan-'||n::text,now()-make_interval(days=>case when n<=10 then 2 else 0 end),1 from generate_series(1,10000) as rows(n)",
      );
      await session.query("analyze query_rate");
      await session.query("set local enable_seqscan = off");
      const { rows } = await session.query<Record<"QUERY PLAN", string>>(
        "explain delete from query_rate where window_start < now() - interval '1 day'",
      );
      return rows.map((row) => row["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("query_rate_window_start_idx");
    expect(plan).not.toContain("Seq Scan");
  });
});

describe("audit_event", () => {
  it("lets audit_writer insert and nothing else, not even read what it wrote", async () => {
    await asRole("audit_writer", (session) =>
      session.query(INSERT_AUDIT, AUDIT_ROW),
    );
    for (const statement of [
      "select count(*) from audit_event",
      "update audit_event set decision = 'allow'",
      "delete from audit_event",
      "truncate audit_event",
    ])
      await expect(
        asRole("audit_writer", (session) => session.query(statement)),
        statement,
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it("lets api_rw read the log and neither write nor change it", async () => {
    await expect(
      asRole("api_rw", (session) =>
        session.query("select count(*) from audit_event"),
      ),
    ).resolves.toBeDefined();
    for (const statement of [
      INSERT_AUDIT,
      "update audit_event set decision = 'allow'",
      "delete from audit_event",
      "truncate audit_event",
    ])
      await expect(
        asRole("api_rw", (session) =>
          session.query(statement, statement === INSERT_AUDIT ? AUDIT_ROW : []),
        ),
        statement,
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it("leaves every other role nothing on it, and holds exactly these rights", async () => {
    const held = await asRole("migrator", async (session) => {
      const found: string[] = [];
      for (const role of ["api_rw", "audit_writer", "jobs_rw"])
        for (const table of ["audit_event", "query_rate"]) {
          const { rows } = await session.query<{ privilege: string }>(HELD, [
            table,
            PRIVILEGES,
            role,
          ]);
          found.push(
            `${role} ${table} ${rows.map((r) => r.privilege).join(",")}`,
          );
        }
      return found;
    });
    expect(held).toEqual([
      "api_rw audit_event SELECT",
      "api_rw query_rate DELETE,INSERT,SELECT,UPDATE",
      "audit_writer audit_event INSERT",
      "audit_writer query_rate ",
      "jobs_rw audit_event ",
      "jobs_rw query_rate ",
    ]);
  });

  it.each([
    ["audit_event_principal_kind_check", ["robot", "cli", "allow"]],
    ["audit_event_via_check", ["person", "email", "allow"]],
    ["audit_event_decision_check", ["person", "cli", "maybe"]],
  ])("refuses a bad value through %s", async (constraint, values) => {
    await expect(
      asRole("audit_writer", (session) => session.query(INSERT_AUDIT, values)),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });
});

const OWNED_APP_RELATIONS = `select namespace.nspname || '.' || class.relname as relation, pg_get_userbyid(class.relowner) as owner
         from pg_class as class
         join pg_namespace as namespace on namespace.oid = class.relnamespace
         where class.relkind in ('r', 'p', 'S', 'v', 'm', 'f')
           and namespace.nspname not in ('pg_catalog', 'information_schema')
           and namespace.nspname not like 'pg_toast%'
           and not (
             class.relkind = 'v'
             and exists (
               select 1 from pg_depend as dependency
               join pg_extension as extension on extension.oid = dependency.refobjid
               where dependency.classid = 'pg_class'::regclass
                 and dependency.objid = class.oid
                 and dependency.objsubid = 0
                 and dependency.refclassid = 'pg_extension'::regclass
                 and dependency.deptype = 'e'
                 and extension.extname = 'pg_stat_statements'
             )
           )`;

describe("ownership", () => {
  it("leaves no table, sequence or view owned by a role but migrator", async () => {
    const { rows } = await asRole("migrator", (session) =>
      session.query<{ relation: string; owner: string }>(OWNED_APP_RELATIONS),
    );
    expect(rows.map((row) => row.relation)).toEqual(
      expect.arrayContaining([
        "public.run",
        "public.run_step",
        "public.job_request",
        "public.run_step_id_seq",
        "public.user",
        "public.session",
        "public.account",
        "public.verification",
        "public.rate_limit",
      ]),
    );
    expect(rows.filter((row) => row.owner !== "migrator")).toEqual([]);
  });
  it("rejects a superuser-owned view outside the extension", async () => {
    const client = new pg.Client({ connectionString: superuserUrl() });
    await client.connect();
    try {
      await client.query("begin");
      await client.query(
        "create view public.ownership_probe as select * from public.pg_stat_statements",
      );
      const { rows } = await client.query<{ relation: string; owner: string }>(
        OWNED_APP_RELATIONS,
      );
      expect(rows.filter((row) => row.owner !== "migrator")).toEqual([
        { relation: "public.ownership_probe", owner: "postgres" },
      ]);
    } finally {
      await client.query("rollback");
      await client.end();
    }
  });
});

// A grant to public reaches every role, the ones added later included, so no
// role-by-role test above would notice one on a new table.
const GRANTS_TO_PUBLIC = `
  select namespace.nspname || '.' || class.relname as object, acl.privilege_type
  from pg_class as class
  join pg_namespace as namespace on namespace.oid = class.relnamespace
  cross join lateral aclexplode(class.relacl) as acl
  where acl.grantee = 0
    and namespace.nspname not in ('pg_catalog', 'information_schema')
    and namespace.nspname not like 'pg_toast%'
  union all
  select 'default privileges of ' || pg_get_userbyid(defaults.defaclrole), acl.privilege_type
  from pg_default_acl as defaults
  cross join lateral aclexplode(defaults.defaclacl) as acl
  where acl.grantee = 0
  union all
  -- A grant by column sits in pg_attribute, not in the table's own ACL.
  select namespace.nspname || '.' || class.relname || '.' || attribute.attname, acl.privilege_type
  from pg_attribute as attribute
  join pg_class as class on class.oid = attribute.attrelid
  join pg_namespace as namespace on namespace.oid = class.relnamespace
  cross join lateral aclexplode(attribute.attacl) as acl
  where acl.grantee = 0
    and namespace.nspname not in ('pg_catalog', 'information_schema')
    and namespace.nspname not like 'pg_toast%'
  union all
  -- A security definer function runs with its owner's rights, so public may
  -- not call one. Postgres grants execute to public on every new function.
  select function.oid::regprocedure::text, acl.privilege_type
  from pg_proc as function
  join pg_namespace as namespace on namespace.oid = function.pronamespace
  cross join lateral aclexplode(
    coalesce(function.proacl, acldefault('f', function.proowner))
  ) as acl
  where function.prosecdef
    and acl.grantee = 0
    and namespace.nspname not in ('pg_catalog', 'information_schema')`;

describe("public", () => {
  it("is granted nothing on any table, sequence, view or security definer function", async () => {
    const { rows } = await asRole("migrator", (session) =>
      session.query(GRANTS_TO_PUBLIC),
    );
    expect(rows).toEqual([]);
  });

  it("is found by that query when a grant exists", async () => {
    const { rows } = await asRole("migrator", async (session) => {
      await session.query("create table planted_for_the_test (id int)");
      await session.query("grant select on planted_for_the_test to public");
      return session.query(GRANTS_TO_PUBLIC);
    });
    expect(rows).toEqual([
      { object: "public.planted_for_the_test", privilege_type: "SELECT" },
    ]);
  });
});

describe("public, by column", () => {
  it("is found by that query when a grant is made on one column", async () => {
    const { rows } = await asRole("migrator", async (session) => {
      await session.query(
        "create table planted_for_the_test (id int, secret text)",
      );
      await session.query(
        "grant select (secret) on planted_for_the_test to public",
      );
      return session.query(GRANTS_TO_PUBLIC);
    });
    expect(rows).toEqual([
      {
        object: "public.planted_for_the_test.secret",
        privilege_type: "SELECT",
      },
    ]);
  });
});

describe("the check constraints", () => {
  it("lets jobs_rw record an expiry step", async () => {
    const { rows } = await asRole("jobs_rw", async (session) => {
      const run = await session.query<{ id: string }>(INSERT_RUN, [
        "expire_query_results",
        "schedule",
        "3b5aa24",
        "running",
      ]);
      await session.query(INSERT_RUN_STEP, [
        run.rows[0]?.id,
        "expire_query_results",
        "expire_results",
        "passed",
      ]);
      return session.query("select kind from run_step where run_id = $1", [
        run.rows[0]?.id,
      ]);
    });
    expect(rows).toEqual([{ kind: "expire_results" }]);
  });

  it.each([
    [
      "user_name_length_check",
      `update "user" set name = repeat('a', $1) where id = 'grants-test-user'`,
      257,
    ],
    [
      "user_email_length_check",
      `update "user" set email = repeat('a', $1) where id = 'grants-test-user'`,
      255,
    ],
    [
      "user_image_length_check",
      `update "user" set image = repeat('a', $1) where id = 'grants-test-user'`,
      2049,
    ],
  ])("refuse a person through %s", async (constraint, update, length) => {
    await expect(
      asRole("api_rw", async (session) => {
        await session.query(INSERT_USER);
        return session.query(update, [length]);
      }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });

  it.each([
    ["run_trigger_check", INSERT_RUN, ["chain", "cron", "3b5aa24", "running"]],
    ["run_status_check", INSERT_RUN, ["chain", "manual", "3b5aa24", "done"]],
  ])("refuse a bad value through %s", async (constraint, statement, values) => {
    await expect(
      asRole("jobs_rw", (session) => session.query(statement, values)),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint,
    });
  });

  it.each([
    ["run_step_kind_check", ["orders", "shell", "passed"]],
    ["run_step_status_check", ["orders", "dbt_model", "running"]],
  ])(
    "refuse a bad value through %s",
    async (constraint, [name, kind, status]) => {
      await expect(
        asRole("jobs_rw", async (session) => {
          const run = await session.query<{ id: string }>(INSERT_RUN, [
            "chain",
            "manual",
            "3b5aa24",
            "running",
          ]);
          return session.query(INSERT_RUN_STEP, [
            run.rows[0]?.id,
            name,
            kind,
            status,
          ]);
        }),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
    },
  );
});

// The dbt tests: the catalog job replaces their definitions, the transform job
// records results and deletes expired ones, the api reads both. No role
// updates either, and the database alone stamps recorded_at.
describe("catalog_dbt_test and dbt_test_result", () => {
  const PRIVILEGES = `select role.rolname as role, privilege
    from pg_roles as role
    cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) as privilege
    where not role.rolsuper and role.rolname <> 'migrator' and not starts_with(role.rolname, 'pg_')
      and (has_table_privilege(role.oid, $1::regclass, privilege)
        or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES')
           then has_any_column_privilege(role.oid, $1::regclass, privilege) else false end)
    order by role.rolname, privilege`;
  const COLUMNS = `select attname::text as column from pg_attribute
    where attrelid = 'dbt_test_result'::regclass and attnum > 0 and not attisdropped
      and has_column_privilege('jobs_rw', attrelid, attnum, $1)
    order by attnum`;
  const TEST = `insert into catalog_dbt_test (id, model_id, test_name, kind, severity)
    values ('test.shop.a.1', 'dbt_model:fct_orders', 'not_null', 'generic', 'error')`;
  const RESULT = `insert into dbt_test_result (run_id, test_id, model_id, status, failures, message, execution_ms)
    values ($1, 'test.shop.a.1', 'dbt_model:fct_orders', 'fail', 3, 'Got 3 results', 9)`;
  const rights = (table: string) =>
    asRole("migrator", async (session) =>
      (
        await session.query<{ role: string; privilege: string }>(PRIVILEGES, [
          table,
        ])
      ).rows.map(({ role, privilege }) => `${role} ${privilege}`),
    );

  it("gives every role exactly its grants: api_rw reads, jobs_rw inserts and deletes, backup_reader reads", async () => {
    expect(await rights("catalog_dbt_test")).toEqual([
      "api_rw SELECT",
      "backup_reader SELECT",
      "jobs_rw DELETE",
      "jobs_rw INSERT",
    ]);
    expect(await rights("dbt_test_result")).toEqual([
      "api_rw SELECT",
      "backup_reader SELECT",
      "jobs_rw DELETE",
      "jobs_rw INSERT",
      "jobs_rw SELECT",
    ]);
  });

  // The declared labels: the catalog job replaces them, the api reads them.
  it("gives catalog_label exactly its grants: api_rw reads, jobs_rw inserts and deletes, backup_reader reads", async () => {
    expect(await rights("catalog_label")).toEqual([
      "api_rw SELECT",
      "backup_reader SELECT",
      "jobs_rw DELETE",
      "jobs_rw INSERT",
    ]);
  });

  // The model folders' READMEs: the catalog job replaces them, the api reads them.
  it("gives catalog_model_folder exactly its grants: api_rw reads, jobs_rw inserts and deletes, backup_reader reads", async () => {
    expect(await rights("catalog_model_folder")).toEqual([
      "api_rw SELECT",
      "backup_reader SELECT",
      "jobs_rw DELETE",
      "jobs_rw INSERT",
    ]);
  });

  // The id that says which cloud datasets are this stack's to drop.
  it("lets jobs_rw read the installation id and no role write it", async () => {
    expect(await rights("installation")).toEqual([
      "backup_reader SELECT",
      "jobs_rw SELECT",
    ]);
    await asRole("jobs_rw", async (session) => {
      expect(
        (await session.query("select id from installation")).rows,
      ).toHaveLength(1);
      for (const statement of [
        "insert into installation default values",
        "update installation set id = gen_random_uuid()",
        "delete from installation",
        "truncate installation",
      ])
        expect(await refused(session, statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
    });
    await asRole("migrator", async (session) => {
      expect(
        await refused(session, "insert into installation default values"),
      ).toMatchObject({ code: "23505" });
      expect(
        await refused(
          session,
          "insert into installation(singleton) values (false)",
        ),
      ).toMatchObject({ code: "23514" });
    });
  });

  it("finds a right a role is given beyond those, by table or by column", async () => {
    const found = await asRole("migrator", async (session) => {
      await session.query(
        "grant update (severity) on catalog_dbt_test to jobs_rw",
      );
      await session.query("grant insert on dbt_test_result to api_rw");
      await session.query("grant select on catalog_dbt_test to audit_writer");
      return [
        ...(
          await session.query<{ role: string; privilege: string }>(PRIVILEGES, [
            "catalog_dbt_test",
          ])
        ).rows,
        ...(
          await session.query<{ role: string; privilege: string }>(PRIVILEGES, [
            "dbt_test_result",
          ])
        ).rows,
      ].map(({ role, privilege }) => `${role} ${privilege}`);
    });
    expect(found).toEqual(
      expect.arrayContaining([
        "jobs_rw UPDATE",
        "api_rw INSERT",
        "audit_writer SELECT",
      ]),
    );
  });

  it("lets jobs_rw insert results but never name recorded_at, and read only what retention compares", async () => {
    const columns = await asRole("migrator", async (session) => ({
      insert: (
        await session.query<{ column: string }>(COLUMNS, ["INSERT"])
      ).rows.map((row) => row.column),
      select: (
        await session.query<{ column: string }>(COLUMNS, ["SELECT"])
      ).rows.map((row) => row.column),
    }));
    expect(columns).toEqual({
      insert: [
        "run_id",
        "test_id",
        "model_id",
        "status",
        "failures",
        "message",
        "execution_ms",
      ],
      select: ["run_id", "test_id", "recorded_at"],
    });
  });

  it("lets jobs_rw replace the definitions and record and expire results, and nothing else", async () => {
    await asRole("jobs_rw", async (session) => {
      const run = await session.query<{ id: string }>(INSERT_RUN, [
        "transform",
        "manual",
        "3b5aa24",
        "running",
      ]);
      const id = run.rows[0]?.id;
      await session.query(TEST);
      await session.query("delete from catalog_dbt_test");
      await session.query(RESULT, [id]);
      await session.query(
        "delete from dbt_test_result where recorded_at < now() - interval '90 days'",
      );
      for (const statement of [
        "select * from catalog_dbt_test",
        "update catalog_dbt_test set severity = 'warn'",
        "truncate catalog_dbt_test",
        "select message from dbt_test_result",
        "select failures from dbt_test_result",
        "update dbt_test_result set status = 'pass'",
        "update dbt_test_result set recorded_at = now() - interval '100 days'",
        "truncate dbt_test_result",
      ])
        expect(await refused(session, statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
      expect(
        await refused(
          session,
          `insert into dbt_test_result (run_id, test_id, model_id, status, execution_ms, recorded_at)
           values ($1, 'test.shop.b.1', 'dbt_model:fct_orders', 'pass', 1, now() - interval '100 days')`,
          [id],
        ),
      ).toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });

  // The dataset scope behind each tested model decides who sees a test's
  // failure count, message and arguments, so only the catalog job writes it.
  it("lets jobs_rw replace the test scopes, api_rw only read them, and nobody else touch them", async () => {
    expect(await rights("catalog_model_test_scope")).toEqual([
      "api_rw SELECT",
      "backup_reader SELECT",
      "jobs_rw DELETE",
      "jobs_rw INSERT",
    ]);
    const SCOPE = `insert into catalog_model_test_scope (model_id, sync_id, datasets)
      values ('dbt_model:fct_orders', $1, '{sales}')`;
    const sync = await asRole("jobs_rw", async (session) => {
      await session.query(
        "insert into catalog_node (id, kind, layer, name) values ('dbt_model:fct_orders', 'dbt_model', 'mart', 'fct_orders')",
      );
      const run = await session.query<{ id: string }>(INSERT_RUN, [
        "catalog",
        "manual",
        "3b5aa24",
        "running",
      ]);
      const synced = await session.query<{ id: string }>(
        "insert into catalog_sync (run_id, git_sha, status) values ($1, '3b5aa24', 'running') returning id",
        [run.rows[0]?.id],
      );
      const id = synced.rows[0]?.id;
      await session.query(SCOPE, [id]);
      await session.query("delete from catalog_model_test_scope");
      await session.query(SCOPE, [id]);
      for (const statement of [
        "select * from catalog_model_test_scope",
        "update catalog_model_test_scope set datasets = '{finance}'",
        "truncate catalog_model_test_scope",
      ])
        expect(await refused(session, statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
      return id;
    });
    await asRole("api_rw", async (session) => {
      await session.query("select * from catalog_model_test_scope");
      for (const statement of [
        SCOPE,
        "update catalog_model_test_scope set datasets = '{finance}'",
        "delete from catalog_model_test_scope",
        "truncate catalog_model_test_scope",
      ])
        expect(
          await refused(session, statement, statement === SCOPE ? [sync] : []),
          statement,
        ).toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });

  it("lets api_rw read both and change neither", async () => {
    await asRole("api_rw", async (session) => {
      await session.query("select * from catalog_dbt_test");
      await session.query("select * from dbt_test_result");
      for (const statement of [
        TEST,
        "update catalog_dbt_test set severity = 'warn'",
        "delete from catalog_dbt_test",
        "truncate catalog_dbt_test",
        "insert into dbt_test_result (run_id, test_id, model_id, status, execution_ms) values (gen_random_uuid(), 'test.shop.a.1', 'dbt_model:fct_orders', 'pass', 1)",
        "update dbt_test_result set status = 'pass'",
        "delete from dbt_test_result",
        "truncate dbt_test_result",
      ])
        expect(await refused(session, statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
    });
  });
});

// The catalog (the `catalog` job writes it, the api reads it) and the count of
// embedding calls. Insert and update are granted by column, which
// has_table_privilege does not report, so the columns are tried below.
describe("the catalog tables and embedding_usage", () => {
  const CATALOG_TABLES = [
    "catalog_node",
    "catalog_edge",
    "catalog_sync",
    "embedding_usage",
  ];
  const NODE = (id: string, extra = "", value = "") =>
    `insert into catalog_node (id, kind, layer, name${extra})
     values ('${id}', 'metric', 'semantic', 'm'${value})`;
  const EDGE = `insert into catalog_edge (child_id, parent_id, level, edge_type)
    values ('metric:a', 'metric:b', 'table', 'depends_on')`;
  const SYNC =
    "insert into catalog_sync (run_id, git_sha, status) values ($1, '3b5aa24', 'running')";

  it("lets jobs_rw write the graph and its sync record, and replace the graph by deleting it", async () => {
    const counts = await asRole("jobs_rw", async (session) => {
      await session.query(NODE("metric:a"));
      await session.query(
        "insert into catalog_node (id, kind, layer, name) values ($1, 'metric', 'semantic', $2)",
        ["metric:b", "b"],
      );
      await session.query(EDGE);
      const run = await session.query<{ id: string }>(INSERT_RUN, [
        "catalog",
        "deploy",
        "3b5aa24",
        "running",
      ]);
      await session.query(SYNC, [run.rows[0]?.id]);
      await session.query("update catalog_sync set status = 'passed'");
      await session.query(
        "update catalog_node set label = 'M' where id = 'metric:a'",
      );
      await session.query("update catalog_edge set level = 'column'");
      const before = await session.query<Record<string, string>>(
        `select (select count(*) from catalog_node) as nodes,
                (select count(*) from catalog_edge) as edges,
                (select count(*) from catalog_sync) as syncs`,
      );
      await session.query("delete from catalog_node where id = 'metric:a'");
      // The edge went with its node.
      const after = await session.query<Record<string, string>>(
        "select count(*) as edges from catalog_edge",
      );
      return [before.rows[0], after.rows[0]];
    });
    expect(counts).toEqual([
      { nodes: "2", edges: "1", syncs: "1" },
      { edges: "0" },
    ]);
  });

  it("leaves synced_at, search_tsv and a node's id to the database", async () => {
    await asRole("jobs_rw", async (session) => {
      await session.query(NODE("metric:a"));
      // search_tsv is generated: refused to every role, jobs_rw included.
      expect(
        await refused(session, NODE("metric:c", ", search_tsv", ", null")),
      ).toMatchObject({ code: "428C9" });
      for (const statement of [
        NODE("metric:c", ", synced_at", ", now() + interval '10 years'"),
        "update catalog_node set synced_at = now() + interval '10 years'",
        "update catalog_node set id = 'metric:z'",
      ])
        expect(await refused(session, statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
    });
  });

  it("stamps synced_at again at every update", async () => {
    const { rows } = await asRole("jobs_rw", async (session) => {
      await session.query(NODE("metric:a"));
      const first = await session.query<{ synced_at: Date }>(
        "select synced_at from catalog_node",
      );
      await session.query("select pg_sleep(0.02)");
      await session.query("update catalog_node set label = 'again'");
      return session.query<{ later: boolean }>(
        "select synced_at > $1 as later from catalog_node",
        [first.rows[0]?.synced_at],
      );
    });
    expect(rows).toEqual([{ later: true }]);
  });

  it("lets api_rw read the catalog and the count", async () => {
    // One statement each, written out: semgrep refuses SQL built from a variable.
    for (const statement of [
      "select count(*) from catalog_node",
      "select count(*) from catalog_edge",
      "select count(*) from catalog_sync",
      "select count(*) from embedding_usage",
    ])
      await expect(
        asRole("api_rw", (session) => session.query(statement)),
        statement,
      ).resolves.toBeDefined();
  });

  it("refuses api_rw every write to the graph and its sync record", async () => {
    await asRole("api_rw", async (session) => {
      for (const statement of [
        NODE("metric:a"),
        EDGE,
        "insert into catalog_sync (git_sha, status) values ('3b5aa24', 'running')",
        "update catalog_node set label = 'x'",
        "update catalog_edge set level = 'column'",
        "update catalog_sync set status = 'passed'",
        "delete from catalog_node",
        "delete from catalog_edge",
        "delete from catalog_sync",
        "truncate catalog_node, catalog_edge, catalog_sync",
      ])
        expect(await refused(session, statement), statement).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
    });
  });

  it.each(["jobs_rw", "api_rw"] as const)(
    "lets %s count an embedding call and read the count, never change it",
    async (role) => {
      const { rows } = await asRole(role, async (session) => {
        const cause =
          role === "api_rw"
            ? crypto.randomUUID()
            : (
                await session.query<{ id: string }>(INSERT_RUN, [
                  "catalog",
                  "manual",
                  "test",
                  "running",
                ])
              ).rows[0]?.id;
        const statement =
          role === "api_rw"
            ? "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, duration_ms, request_id) values ('openai', 'text-embedding-3-large', 10, 2, 'query', false, 7, $1)"
            : "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, duration_ms, run_id) values ('openai', 'text-embedding-3-large', 10, 2, 'document', false, 7, $1)";
        await session.query(statement, [cause]);
        await session.query(statement, [cause]);
        for (const statement of [
          "update embedding_usage set tokens = 0",
          "delete from embedding_usage",
          "truncate embedding_usage",
        ])
          expect(await refused(session, statement), statement).toMatchObject(
            INSUFFICIENT_PRIVILEGE,
          );
        return session.query(
          `select count(*) as calls,
                  bool_and(at >= now() - interval '1 minute' and at <= clock_timestamp()) as moment
           from embedding_usage`,
        );
      });
      expect(rows).toEqual([{ calls: "2", moment: true }]);
    },
  );

  it.each(["jobs_rw", "api_rw"] as const)(
    "refuses %s an at or an id of its own on embedding_usage",
    async (role) => {
      await asRole(role, async (session) => {
        for (const statement of [
          "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, at) values ('openai', 'test', 10, 2, 'query', false, now() - interval '10 years')",
          "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, id) values ('openai', 'test', 10, 2, 'query', false, 1)",
        ])
          expect(await refused(session, statement), statement).toMatchObject(
            INSUFFICIENT_PRIVILEGE,
          );
      });
    },
  );

  // What a role holds on a table, as the privileges it should not: at table
  // level (HELD) and on any column, which has_table_privilege does not see.
  const COLUMN_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];
  const COLUMNS_WITH = `select attname::text as attname from pg_attribute
    where attrelid = $2::regclass and attnum > 0 and not attisdropped
      and has_column_privilege($1, $2::regclass, attnum, $3)
    order by attname`;
  async function rightsOn(
    session: pg.PoolClient,
    role: string,
    table: string,
    privileges: string[],
  ) {
    const found: string[] = [];
    const held = await session.query<{ privilege: string }>(HELD, [
      table,
      privileges,
      role,
    ]);
    found.push(...held.rows.map((row) => `${table} ${row.privilege}`));
    const columnPrivileges = privileges.filter((privilege) =>
      COLUMN_PRIVILEGES.includes(privilege),
    );
    if (columnPrivileges.length > 0) {
      const columns = await session.query<{ attname: string }>(COLUMNS_WITH, [
        role,
        table,
        columnPrivileges.join(","),
      ]);
      found.push(...columns.rows.map((row) => `${table}.${row.attname}`));
    }
    return found;
  }
  const SEQUENCE_RIGHTS = `select privilege from unnest(array['USAGE', 'SELECT', 'UPDATE']) as privilege
    where has_sequence_privilege($1, 'embedding_usage_id_seq', privilege) order by privilege`;
  const ALL_WRITES = [
    "INSERT",
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
  ];
  const GRAPH_TABLES = ["catalog_node", "catalog_edge", "catalog_sync"];
  const USAGE_NOT_CHANGED = [
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
  ];

  async function everyRight(
    role: string,
    tables: string[],
    privileges: string[],
  ) {
    return asRole("migrator", async (session) => {
      const found: string[] = [];
      for (const table of tables)
        found.push(...(await rightsOn(session, role, table, privileges)));
      return found;
    });
  }

  it("holds no write right of api_rw on the graph or its sync record, by table or by column", async () => {
    expect(await everyRight("api_rw", GRAPH_TABLES, ALL_WRITES)).toEqual([]);
  });

  it("finds a write right api_rw is given on the graph, whether by table or by column", async () => {
    const found = await asRole("migrator", async (session) => {
      await session.query("grant insert (label) on catalog_node to api_rw");
      await session.query("grant references (name) on catalog_node to api_rw");
      await session.query("grant update on catalog_edge to api_rw");
      await session.query("grant truncate on catalog_sync to api_rw");
      await session.query("grant trigger on catalog_node to api_rw");
      const rights: string[] = [];
      for (const table of GRAPH_TABLES)
        rights.push(...(await rightsOn(session, "api_rw", table, ALL_WRITES)));
      return rights;
    });
    expect(found).toEqual(
      expect.arrayContaining([
        "catalog_node TRIGGER",
        "catalog_node.label",
        "catalog_node.name",
        "catalog_edge UPDATE",
        "catalog_edge.child_id",
        "catalog_sync TRUNCATE",
      ]),
    );
  });

  it("gives jobs_rw no truncate, references or trigger on any of them, and no delete of a sync record or a count", async () => {
    expect(
      await everyRight(
        "jobs_rw",
        [...GRAPH_TABLES, "embedding_usage"],
        ["TRUNCATE", "REFERENCES", "TRIGGER"],
      ),
    ).toEqual([]);
    expect(
      await everyRight(
        "jobs_rw",
        ["catalog_sync", "embedding_usage"],
        ["DELETE"],
      ),
    ).toEqual([]);
  });

  it("gives jobs_rw exactly the node columns the job fills, and never synced_at, search_tsv or the table-wide insert and update", async () => {
    const columns = await asRole("migrator", async (session) => {
      const read = async (privilege: string) =>
        (
          await session.query<{ attname: string }>(COLUMNS_WITH, [
            "jobs_rw",
            "catalog_node",
            privilege,
          ])
        ).rows.map((row) => row.attname);
      const tableWide = await session.query<{ privilege: string }>(HELD, [
        "catalog_node",
        ["INSERT", "UPDATE"],
        "jobs_rw",
      ]);
      return {
        insert: await read("INSERT"),
        update: await read("UPDATE"),
        tableWide: tableWide.rows,
      };
    });
    const fills = [
      "attrs",
      "dataset",
      "datasets",
      "description",
      "embedding",
      "embedding_hash",
      "embedding_model",
      "kind",
      "label",
      "layer",
      "name",
      "search_text",
      "template",
    ];
    expect(columns).toEqual({
      insert: [...fills, "id"].sort(),
      update: fills,
      tableWide: [],
    });
  });

  it.each(["jobs_rw", "api_rw"] as const)(
    "gives %s no update, delete, truncate, references or trigger on embedding_usage, and no update of its sequence",
    async (role) => {
      expect(
        await everyRight(role, ["embedding_usage"], USAGE_NOT_CHANGED),
      ).toEqual([]);
      const { rows } = await asRole("migrator", (session) =>
        session.query<{ privilege: string }>(SEQUENCE_RIGHTS, [role]),
      );
      // usage is what nextval takes; select would read last_value, update setval.
      expect(rows).toEqual([{ privilege: "USAGE" }]);
    },
  );

  it("finds a right to change a count, whether by column, by table or on the sequence", async () => {
    const found = await asRole("migrator", async (session) => {
      await session.query(
        "grant update (tokens) on embedding_usage to jobs_rw",
      );
      await session.query("grant delete on embedding_usage to api_rw");
      await session.query(
        "grant update on sequence embedding_usage_id_seq to api_rw",
      );
      const sequence = await session.query<{ privilege: string }>(
        SEQUENCE_RIGHTS,
        ["api_rw"],
      );
      return {
        jobs: await rightsOn(
          session,
          "jobs_rw",
          "embedding_usage",
          USAGE_NOT_CHANGED,
        ),
        api: await rightsOn(
          session,
          "api_rw",
          "embedding_usage",
          USAGE_NOT_CHANGED,
        ),
        sequence: sequence.rows.map((row) => row.privilege),
      };
    });
    expect(found.jobs).toEqual(["embedding_usage.tokens"]);
    expect(found.api).toEqual(["embedding_usage DELETE"]);
    expect(found.sequence).toEqual(["UPDATE", "USAGE"]);
  });

  it.each(["audit_writer"] as const)(
    "leaves %s nothing on them, the sequence included",
    async (role) => {
      const held = await everyRight(role, CATALOG_TABLES, [...PRIVILEGES]);
      expect(held).toEqual([]);
      const { rows } = await asRole("migrator", (session) =>
        session.query<{ privilege: string }>(SEQUENCE_RIGHTS, [role]),
      );
      expect(rows).toEqual([]);
    },
  );

  it("finds a right another role is given on the count's sequence", async () => {
    const { rows } = await asRole("migrator", async (session) => {
      await session.query(
        "grant usage on sequence embedding_usage_id_seq to audit_writer",
      );
      return session.query<{ privilege: string }>(SEQUENCE_RIGHTS, [
        "audit_writer",
      ]);
    });
    expect(rows).toEqual([{ privilege: "USAGE" }]);
  });
});

async function refused(
  session: pg.PoolClient,
  statement: string,
  values: readonly unknown[] = [],
  checkDeferred = false,
) {
  await session.query("savepoint attempt");
  const error: unknown = await (async () => {
    await session.query(statement, [...values]);
    if (checkDeferred) await session.query("set constraints all immediate");
  })().then(
    () => null,
    (caught: unknown) => caught,
  );
  await session.query("rollback to savepoint attempt");
  return error;
}

describe("query result grants and database invariants", () => {
  it("grants only the required result columns and expiry execution", async () => {
    await asRole("migrator", async (session) => {
      const rights = await session.query<{
        role: string;
        table: string;
        privilege: string;
      }>(
        `select role, tables as table, privilege from unnest(array['api_rw','jobs_rw','audit_writer']) role cross join unnest(array['query_result','query_result_row','query_result_link']) tables cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege where has_table_privilege(role, tables, privilege) or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES') then has_any_column_privilege(role, tables, privilege) else false end order by role, tables, privilege`,
      );
      expect(rights.rows).toEqual([
        ...["DELETE", "INSERT", "SELECT"].map((privilege) => ({
          role: "api_rw",
          table: "query_result",
          privilege,
        })),
        ...["INSERT", "SELECT", "UPDATE"].map((privilege) => ({
          role: "api_rw",
          table: "query_result_link",
          privilege,
        })),
        ...["INSERT", "SELECT"].map((privilege) => ({
          role: "api_rw",
          table: "query_result_row",
          privilege,
        })),
      ]);
      const columns = await session.query(
        `select relname, attname, privilege from pg_class join pg_attribute on attrelid = pg_class.oid cross join unnest(array['INSERT','UPDATE']) privilege where relname in ('query_result','query_result_link','query_result_row') and attnum > 0 and not attisdropped and has_column_privilege('api_rw', pg_class.oid, attnum, privilege) order by relname, privilege, attname`,
      );
      expect(columns.rows).toEqual([
        ...[
          "aql_hash",
          "bytes",
          "columns",
          "dataset",
          "expires_at",
          "id",
          "masking",
          "page_export_id",
          "principal_id",
          "principal_kind",
          "publication_xid",
          "row_scope",
          "sql_hash",
          "total_rows",
        ].map((attname) => ({
          relname: "query_result",
          attname,
          privilege: "INSERT",
        })),
        ...[
          "connection",
          "digest",
          "expires_at",
          "principal_id",
          "principal_kind",
          "result_id",
        ].map((attname) => ({
          relname: "query_result_link",
          attname,
          privilege: "INSERT",
        })),
        {
          relname: "query_result_link",
          attname: "revoked_at",
          privilege: "UPDATE",
        },
        ...[
          "cells",
          "ordinal",
          "principal_id",
          "principal_kind",
          "result_id",
        ].map((attname) => ({
          relname: "query_result_row",
          attname,
          privilege: "INSERT",
        })),
      ]);
      const executors = await session.query<{
        rolname: string;
        rolsuper: boolean;
        allowed: boolean;
      }>(
        `select rolname, rolsuper, has_function_privilege(oid,'expire_query_results()','EXECUTE') as allowed from pg_roles where rolname <> 'migrator'`,
      );
      const publishers = await session.query<{
        rolname: string;
        rolsuper: boolean;
        publish: boolean;
        interrupt: boolean;
      }>(`select rolname,rolsuper,
        has_function_privilege(oid,'publish_query_result(uuid)','EXECUTE') as publish,
        has_function_privilege(oid,'interrupt_overdue_query_result(uuid,text,text)','EXECUTE') as interrupt
        from pg_roles where rolname <> 'migrator'`);
      for (const role of publishers.rows) {
        expect(role.publish, role.rolname).toBe(
          role.rolsuper || role.rolname === "api_rw",
        );
        expect(role.interrupt, role.rolname).toBe(role.publish);
      }
      for (const role of executors.rows)
        expect(role.allowed, role.rolname).toBe(
          role.rolsuper || role.rolname === "jobs_rw",
        );
      expect(
        (
          await session.query(
            `select rolname from pg_roles where rolname in ('api_rw','jobs_rw','audit_writer') and has_schema_privilege(oid,'public','CREATE')`,
          )
        ).rows,
      ).toEqual([]);
      const fn = await session.query(
        `select prosecdef, proconfig, pg_get_userbyid(proowner) as owner from pg_proc where oid = 'expire_query_results()'::regprocedure`,
      );
      expect(fn.rows).toEqual([
        {
          prosecdef: true,
          owner: "migrator",
          proconfig: ["search_path=pg_catalog, pg_temp"],
        },
      ]);
    });
  });

  it("expires only expired results and cascades their rows and links as jobs_rw", async () => {
    const session = await pools.get("migrator")?.connect();
    if (session === undefined) throw new Error("No migrator pool");
    try {
      await session.query(
        `insert into query_result (id, principal_kind, principal_id, dataset, aql_hash, sql_hash, columns, total_rows, bytes, created_at, expires_at) values ('00000000-0000-0000-0000-000000000001','person','expiry','sales','a','s','[]',1,1,now() - interval '25 hours',now() - interval '1 hour'), ('00000000-0000-0000-0000-000000000002','person','expiry','sales','a','s','[]',1,1,now(),now() + interval '1 day')`,
      );
      await session.query(
        `insert into query_result_row (result_id,ordinal,cells,principal_kind,principal_id) values ('00000000-0000-0000-0000-000000000001',0,'["x"]','person','expiry')`,
      );
      await session.query(
        `insert into query_result_link (digest,result_id,principal_kind,principal_id,expires_at,connection) values (decode(repeat('00',32),'hex'),'00000000-0000-0000-0000-000000000001','person','expiry',now(),jsonb_build_object('kind','session','id','test'))`,
      );

      expect(
        (
          await pools
            .get("jobs_rw")
            ?.query("select expire_query_results() as count")
        )?.rows,
      ).toEqual([{ count: 1 }]);

      expect(
        (
          await session.query(
            "select id from query_result where principal_id = 'expiry'",
          )
        ).rows,
      ).toEqual([{ id: "00000000-0000-0000-0000-000000000002" }]);
      expect(
        (
          await session.query(
            "select * from query_result_row where result_id = '00000000-0000-0000-0000-000000000001'",
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await session.query(
            "select * from query_result_link where result_id = '00000000-0000-0000-0000-000000000001'",
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await session.query(
        "delete from query_result where principal_id = 'expiry'",
      );
      session.release();
    }
  });

  it("refuses negative counts, negative ordinals, missing expiry and a digest other than 32 bytes", async () => {
    await asRole("migrator", async (session) => {
      for (const [rows, bytes, expiry, code] of [
        [-1, 0, new Date(), "23514"],
        [0, -1, new Date(), "23514"],
        [0, 0, null, "23502"],
      ]) {
        expect(
          await refused(
            session,
            `insert into query_result (principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,expires_at) values ('person','constraints','sales','a','s','[]',$1,$2,$3)`,
            [rows, bytes, expiry],
          ),
        ).toMatchObject({ code });
      }
      const { rows } = await session.query<{ id: string }>(
        `insert into query_result (principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,expires_at) values ('person','constraints','sales','a','s','[]',0,0,now() + interval '24 hours') returning id`,
      );
      for (const [statement, values] of [
        [
          "insert into query_result_row (result_id,ordinal,cells,principal_kind,principal_id) values ($1,-1,'[]','person','constraints')",
          [rows[0]?.id],
        ],
        [
          "insert into query_result_link (result_id,digest,principal_kind,principal_id,expires_at,connection) values ($1,decode('00','hex'),'person','constraints',now(),jsonb_build_object('kind','session','id','test'))",
          [rows[0]?.id],
        ],
      ] as const) {
        expect(await refused(session, statement, values)).toMatchObject({
          code: "23514",
        });
      }
    });
  });

  it("enforces result and link retention in Postgres and refuses api backdating", async () => {
    await asRole("api_rw", async (session) => {
      for (const statement of [
        "insert into query_result (principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,expires_at) values ('person','retention','sales','a','s','[]',0,0,now() + interval '25 hours')",
        "insert into query_result_link (digest,result_id,principal_kind,principal_id,expires_at,connection) values (decode(repeat('11',32),'hex'),gen_random_uuid(),'person','retention',now() + interval '16 minutes',jsonb_build_object('kind','session','id','test'))",
      ])
        expect(await refused(session, statement)).toMatchObject({
          code: "23514",
        });
      for (const statement of [
        "insert into query_result (principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,created_at,expires_at) values ('person','retention','sales','a','s','[]',0,0,now(),now() + interval '24 hours')",
        "insert into query_result_link (digest,result_id,principal_kind,principal_id,created_at,expires_at,connection) values (decode(repeat('11',32),'hex'),gen_random_uuid(),'person','retention',now(),now() + interval '15 minutes',jsonb_build_object('kind','session','id','test'))",
      ])
        expect(await refused(session, statement)).toMatchObject(
          INSUFFICIENT_PRIVILEGE,
        );
    });
  });

  it("binds row and link principals to their result in Postgres", async () => {
    await asRole("migrator", async (session) => {
      const inserted = await session.query<{ id: string }>(
        "insert into query_result (principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,expires_at) values ('person','binding','sales','a','s','[]',1,1,now() + interval '24 hours') returning id",
      );
      for (const statement of [
        "insert into query_result_row (result_id,ordinal,cells,principal_kind,principal_id) values ($1,0,'[]','person','another')",
        "insert into query_result_link (digest,result_id,principal_kind,principal_id,expires_at,connection) values (decode(repeat('11',32),'hex'),$1,'person','another',now() + interval '15 minutes',jsonb_build_object('kind','session','id','test'))",
      ]) {
        expect(
          await refused(session, statement, [inserted.rows[0]?.id], true),
        ).toMatchObject({ code: "23503" });
      }
    });
  });

  it("serializes expiry with finish under the same named transaction lock", async () => {
    await asRole("migrator", async (session) => {
      await session.query(
        "select pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'))",
      );
      const expiring = asRole("jobs_rw", (jobs) =>
        jobs.query("select expire_query_results()"),
      );
      let waiting = 0;
      try {
        for (let attempt = 0; attempt < 100 && waiting === 0; attempt++) {
          const locks = await session.query<{ count: number }>(
            "select count(*)::int from pg_locks where locktype = 'advisory' and objid::bigint = (hashtext('metrics_book.query_result_caps')::bigint & 4294967295) and database=(select oid from pg_database where datname=current_database()) and not granted",
          );
          waiting = locks.rows[0]?.count ?? 0;
        }
      } finally {
        await session.query("rollback");
        await expiring;
      }
      expect(waiting).toBe(1);
    });
  });
});

describe("ops evidence column grants", () => {
  it.each(ROLES.filter((role) => role !== "migrator"))(
    "gives %s exactly its evidence columns",
    async (role) => {
      await asRole("migrator", async (session) => {
        const columns = await session.query<{
          relname: string;
          attname: string;
          privilege: string;
        }>(
          `select relname, attname, privilege from pg_class join pg_attribute on attrelid = pg_class.oid
           cross join unnest(array['INSERT','UPDATE','REFERENCES']) privilege
           where relnamespace = 'public'::regnamespace and relname in ('query_execution','embedding_usage')
             and attnum > 0 and not attisdropped and has_column_privilege($1, pg_class.oid, attnum, privilege)
           order by relname, privilege, attname`,
          [role],
        );
        const embedding = [
          "cost_micro_usd",
          "duration_ms",
          "model",
          "provider",
          "purpose",
          "request_id",
          "run_id",
          "tokens",
          "tokens_estimated",
        ];
        expect(columns.rows).toEqual([
          ...(["api_rw", "jobs_rw"].includes(role)
            ? embedding
                .filter(
                  (attname) =>
                    attname !== (role === "api_rw" ? "run_id" : "request_id"),
                )
                .map((attname) => ({
                  relname: "embedding_usage",
                  attname,
                  privilege: "INSERT",
                }))
            : []),
          ...(role === "api_rw"
            ? ["git_sha", "request_id", "sql"].map((attname) => ({
                relname: "query_execution",
                attname,
                privilege: "INSERT",
              }))
            : []),
        ]);
      });
    },
  );
});

it("agrees with the catalog path rule on every preview path vector", async () => {
  const paths = [
    "",
    "/etc/passwd.html",
    "//x.html",
    "C:/x.html",
    "C:x.html",
    "q:report.html",
    "ab:c.html",
    "x/C:y.html",
    "../x.html",
    "a/../x.html",
    "a/..",
    "x.txt",
    "x.HTML",
    "..\\x.html",
    "a\\..\\x.html",
    "a\\b.html",
    "%2e%2e/x.html",
    "%2E%2E%2Fx.html",
    "..%2fx.html",
    "%252e%252e/x.html",
    "a..b.html",
    "..a/x.html",
    "./x.html",
    "a/./x.html",
    "a//x.html",
    "a/",
    "x\n.html",
    "x.html\n",
    "a\n../x.html",
    "\n/etc/x.html",
    "a\tb.html",
    "a\rb.html",
    "a\u0001b.html",
    "a\u007fb.html",
    "a\u0085b.html",
    "a\u0000b.html",
    "a\u202eb.html",
    ".html",
    "Sales Report.html",
    "\u00f8/\u00e6.html",
    "x.html/y.html",
    "fixtures/ecommerce/executive/flash.html",
    "folder/sales.html",
    "fixtures/ecommerce/acquisition/acquisition.html",
    "fixtures/ecommerce/customers/retention.html",
    "fixtures/ecommerce/executive/profit.html",
    "fixtures/ecommerce/operations/operations.html",
    "fixtures/ecommerce/products/inventory.html",
    "fixtures/ecommerce/products/merchandising.html",
    "fixtures/ecommerce/site/funnel.html",
    "acquisition/acquisition.html",
    "customers/retention.html",
    "executive/flash.html",
    "executive/profit.html",
    "operations/operations.html",
    "products/inventory.html",
    "products/merchandising.html",
    "site/funnel.html",
  ];
  await asRole("jobs_rw", async (session) => {
    const run = await session.query<{ id: string }>(INSERT_RUN, [
      "preview",
      "manual",
      "sample",
      "passed",
    ]);
    for (const path of paths) {
      const error = await refused(
        session,
        "insert into report_preview (report_path,role,theme,png,sha256,rendered_at,run_id) values ($1,'viewer','light',decode('89504e470d0a1a0a','hex'),encode(sha256(decode('89504e470d0a1a0a','hex')),'hex'),now(),$2)",
        [path, run.rows[0]?.id],
      );
      expect(error === null, JSON.stringify(path)).toBe(validReportPath(path));
    }
  });
});

it("uses the project format role rule and accepts every valid template role", async () => {
  const pattern = new RegExp(
    roleSchema.items.properties.roles.items.pattern,
    "u",
  );
  const principals = z
    .object({
      principals: z.record(
        z.string(),
        z.object({ roles: z.array(z.string()) }),
      ),
    })
    .parse(
      parse(
        readFileSync(
          new URL(
            "../../../cli/src/metrics_book/assets/project/access/tests/testdata/principals.yaml",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
  const roles = new Set(
    Object.values(principals.principals).flatMap(
      (principal) => principal.roles,
    ),
  );
  for (const invalid of [
    "a\u00a0b",
    "a\x01b",
    "a;b",
    "../x",
    "ADMIN",
    "",
    "session:role:admin",
  ])
    roles.add(invalid);
  await asRole("jobs_rw", async (session) => {
    const run = await session.query<{ id: string }>(INSERT_RUN, [
      "preview",
      "manual",
      "sample",
      "passed",
    ]);
    for (const role of roles) {
      const error = await refused(
        session,
        "insert into report_preview (report_path,role,theme,png,sha256,rendered_at,run_id) values ('roles.html',$1,'light',decode('89504e470d0a1a0a','hex'),encode(sha256(decode('89504e470d0a1a0a','hex')),'hex'),now(),$2)",
        [role, run.rows[0]?.id],
      );
      expect(error === null, role).toBe(pattern.test(role));
    }
  });
});

it("allows inserting a download binding but forbids changing it or its expiry", async () => {
  await asRole("api_rw", async (session) => {
    const rights = await session.query(
      "select has_column_privilege('api_rw','query_result_link','connection','INSERT') as insert, has_column_privilege('api_rw','query_result_link','connection','UPDATE') as update, has_column_privilege('api_rw','query_result_link','expires_at','UPDATE') as expiry",
    );
    expect(rights.rows).toEqual([
      { insert: true, update: false, expiry: false },
    ]);
  });
});

it.each([{}, { kind: "oauth", id: "client" }, { kind: "api_key", id: 1 }])(
  "refuses an incomplete download credential binding %j",
  async (connection) => {
    await expect(
      asRole("api_rw", (session) =>
        session.query(
          "insert into query_result_link (digest,result_id,principal_kind,principal_id,expires_at,connection) values (decode(repeat('22',32),'hex'),gen_random_uuid(),'person','binding',now(),$1)",
          [connection],
        ),
      ),
    ).rejects.toMatchObject({
      constraint: "query_result_link_connection_check",
    });
  },
);

it("refuses a download link without a credential binding in Postgres", async () => {
  await expect(
    asRole("api_rw", (session) =>
      session.query(
        "insert into query_result_link (digest,result_id,principal_kind,principal_id,expires_at) values (decode(repeat('33',32),'hex'),gen_random_uuid(),'person','binding',now())",
      ),
    ),
  ).rejects.toMatchObject({ code: "23502", column: "connection" });
});

it("sweeps expired links without expiring their live result or live links", async () => {
  const session = await pools.get("migrator")?.connect();
  if (!session) throw new Error("Missing migrator");
  try {
    await session.query("begin");
    const inserted = await session.query<{ id: string }>(
      "insert into query_result (principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,expires_at) values ('person','link_sweep','sales','a','s','[]',0,0,now()+interval '24 hours') returning id",
    );
    const id = inserted.rows[0]?.id;
    await session.query(
      `insert into query_result_link (digest,result_id,principal_kind,principal_id,expires_at,connection) values (decode(repeat('44',32),'hex'),$1,'person','link_sweep',now()-interval '1 second','{"kind":"session","id":"test"}'),(decode(repeat('55',32),'hex'),$1,'person','link_sweep',now()+interval '1 minute','{"kind":"session","id":"test"}')`,
      [id],
    );
    await session.query("select expire_query_results()");
    expect(
      (
        await session.query(
          "select count(*)::int as count from query_result_link where result_id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    expect(
      (
        await session.query(
          "select count(*)::int as count from query_result where id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
  } finally {
    await session.query("rollback");
    session.release();
  }
});

async function syncTablePrivileges(session: pg.PoolClient, table: string) {
  return (
    await session.query<{
      role: string;
      privilege: string;
      grantable: boolean;
    }>(
      `select role, privilege, has_table_privilege(role,$1,privilege||' WITH GRANT OPTION') or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES') then has_any_column_privilege(role,$1,privilege||' WITH GRANT OPTION') else false end as grantable from (select rolname::text as role from pg_roles where rolname!='migrator' and not rolsuper and not starts_with(rolname,'pg_')) roles
     cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
     where has_table_privilege(role,$1,privilege) or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES') then has_any_column_privilege(role,$1,privilege) else false end order by role,privilege`,
      [table],
    )
  ).rows;
}

it.each([
  "sync_admission",
  "sync_authorization_request",
  "sync_caller",
  "sync_grant",
  "sync_quota",
  "sync_verification",
])("pins every runtime privilege on %s", async (table) => {
  await asRole("migrator", async (session) => {
    expect(await syncTablePrivileges(session, table)).toEqual([
      // The API reads callers only through sync_caller_for.
      ...(table === "sync_admission" || table === "sync_caller"
        ? []
        : [{ role: "api_rw", privilege: "SELECT", grantable: false }]),
      {
        role: "backup_reader",
        // Backups exclude caller data, as they exclude sessions.
        privilege: table === "sync_caller" ? "MAINTAIN" : "SELECT",
        grantable: false,
      },
      ...(table === "sync_admission"
        ? ["SELECT", "UPDATE"]
        : table === "sync_caller"
          ? // Retention deletes callers a week after they expire.
            ["DELETE", "INSERT", "SELECT", "UPDATE"]
          : ["INSERT", "SELECT", "UPDATE"]
      ).map((privilege) => ({
        role: "sync_owner",
        privilege,
        grantable: false,
      })),
    ]);
  });
});

it.each(["password_link", "password_credential"])(
  "pins every runtime privilege on %s: no role but access_owner reads it, and backups only lock it",
  async (table) => {
    await asRole("migrator", async (session) => {
      expect(await syncTablePrivileges(session, table)).toEqual([
        ...["INSERT", "SELECT", "UPDATE"].map((privilege) => ({
          role: "access_owner",
          privilege,
          grantable: false,
        })),
        // pg_dump locks the table but never reads a hash or a link digest.
        { role: "backup_reader", privilege: "MAINTAIN", grantable: false },
      ]);
      const readable = await session.query<{ select: boolean }>(
        `select has_table_privilege('backup_reader', $1, 'select') as select`,
        [`public.${table}`],
      );
      expect(readable.rows).toEqual([{ select: false }]);
    });
  },
);

it("lets access_owner read revocations and name only the person of a new one, and no other role ask whether a link works", async () => {
  await asRole("migrator", async (session) => {
    const { rows } = await session.query<{ name: string }>(
      `select attname as name from pg_attribute
        where attrelid = 'public.oauth_revocation'::regclass
          and attnum > 0 and not attisdropped
          and has_column_privilege('access_owner', attrelid, attnum, 'insert')`,
    );
    expect(rows).toEqual([{ name: "user_id" }]);
    const held = await session.query<{ privilege: string }>(HELD, [
      "public.oauth_revocation",
      PRIVILEGES,
      "access_owner",
    ]);
    expect(held.rows).toEqual([{ privilege: "SELECT" }]);
    const changes = await session.query<{ any: boolean }>(
      `select has_any_column_privilege('access_owner', 'public.oauth_revocation', 'update, references') as any`,
    );
    expect(changes.rows).toEqual([{ any: false }]);
    const callers = await session.query<{ role: string }>(
      `select rolname as role from pg_roles
        where not rolsuper and not starts_with(rolname, 'pg_')
          and has_function_privilege(rolname, 'public.password_link_live(public.password_link)', 'execute')`,
    );
    expect(callers.rows).toEqual([{ role: "access_owner" }]);
  });
});

it.each(["kept_answer", "compiled_sql"])(
  "pins every runtime privilege on %s: the api keeps and drops rows, and backups only lock it",
  async (table) => {
    await asRole("migrator", async (session) => {
      expect(await syncTablePrivileges(session, table)).toEqual([
        // UPDATE is granted on used_at alone.
        ...["DELETE", "INSERT", "SELECT", "UPDATE"].map((privilege) => ({
          role: "api_rw",
          privilege,
          grantable: false,
        })),
        // pg_dump locks the table but never reads a kept answer or its SQL.
        { role: "backup_reader", privilege: "MAINTAIN", grantable: false },
      ]);
      const access = await session.query<{
        select: boolean;
        update: boolean;
      }>(
        `select has_table_privilege('backup_reader', $1, 'select') as select,
           has_table_privilege('api_rw', $1, 'update') as update`,
        [`public.${table}`],
      );
      expect(access.rows).toEqual([{ select: false, update: false }]);
    });
  },
);

it("pins the columns the api may change of a stored compile: its SQL with all its MAC is made over but the key, and its age", async () => {
  await asRole("migrator", async (session) => {
    const { rows } = await session.query<{ name: string }>(
      `select attname as name from pg_attribute
        where attrelid = 'public.compiled_sql'::regclass
          and attnum > 0 and not attisdropped
          and has_column_privilege('api_rw', attrelid, attnum, 'update')
        order by attname`,
    );
    expect(rows.map((row) => row.name)).toEqual([
      "columns",
      "data_source",
      "mac",
      "sql",
      "used_at",
      "utc_day",
    ]);
    const others = await session.query<{ role: string }>(
      `select rolname as role from pg_roles
        where rolname in ('audit_writer', 'backup_reader', 'jobs_rw', 'access_owner')
          and has_any_column_privilege(rolname, 'public.compiled_sql', 'select, insert, update')`,
    );
    expect(others.rows).toEqual([]);
  });
});

it("gives access_owner nothing to read of audit_event but when an administrator was suspended", async () => {
  const { rows } = await asRole("migrator", (session) =>
    session.query(
      `select array(select privilege from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
           where has_table_privilege('access_owner','public.audit_event',privilege)) as table_rights,
         array(select attname::text from pg_attribute
           where attrelid='public.audit_event'::regclass and attnum>0 and not attisdropped
             and has_column_privilege('access_owner',attrelid,attnum,'SELECT')) as columns_read,
         pg_get_userbyid(p.proowner) as owner,p.prosecdef,p.proconfig,pg_get_function_result(p.oid) as answers,
         array(select pg_get_userbyid(grantee)::text from aclexplode(p.proacl)
           where grantee<>p.proowner) as callers
       from pg_proc p where p.oid='public.access_admin_suspended_since(text)'::regprocedure`,
    ),
  );
  expect(rows).toEqual([
    {
      table_rights: ["INSERT"],
      columns_read: [],
      owner: "migrator",
      prosecdef: true,
      proconfig: ["search_path=pg_catalog, public, pg_temp"],
      answers: "timestamp with time zone",
      callers: ["access_owner"],
    },
  ]);
});

it("gives access_owner nothing on rate_limit: password counts are keyed under the api's secret, which the database never holds", async () => {
  await asRole("migrator", async (session) => {
    const { rows } = await session.query<{
      table: boolean;
      column: boolean;
    }>(
      `select
         has_table_privilege('access_owner', 'public.rate_limit',
           'select, insert, update, delete, truncate, references, trigger') as table,
         has_any_column_privilege('access_owner', 'public.rate_limit',
           'select, insert, update, references') as column`,
    );
    expect(rows).toEqual([{ table: false, column: false }]);
  });
});

it("refuses sync audit forgery from a migrator session", async () => {
  await asRole("migrator", async (session) => {
    await expect(
      session.query(`insert into public.audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision)
      values('service_account','forged','api',gen_random_uuid(),'sync_verification','sync','deployment','allow')`),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });
});

const SYNC_FUNCTIONS = [
  ["sync_admit", true, ["jobs_rw", "sync_grant_consumer"]],
  ["sync_audit_guard", false, []],
  ["sync_caller_decide", true, ["api_rw"]],
  ["sync_caller_for", true, ["api_rw"]],
  ["sync_caller_prune", true, ["jobs_rw"]],
  ["sync_commit_guard", true, []],
  ["sync_consume", true, ["sync_grant_consumer"]],
  ["sync_current", false, ["sync_owner"]],
  ["sync_decide", true, ["api_rw"]],
  ["sync_enqueue_manual", true, ["api_rw"], 12],
  ["sync_generation_leased", true, ["jobs_rw"]],
  [
    "sync_job_args_valid",
    false,
    ["api_rw", "chain_owner", "jobs_rw", "sync_owner"],
  ],
  ["sync_job_enqueue_guard", false, []],
  ["sync_limits_valid", false, ["sync_owner"]],
  ["sync_lock", false, ["sync_owner"]],
  ["sync_masks_valid", false, ["sync_owner"]],
  ["sync_poll", true, ["sync_grant_consumer"]],
  ["sync_quota_observation", true, ["jobs_rw"]],
  ["sync_refusal", true, ["sync_grant_consumer"]],
  ["sync_release_read", true, ["sync_grant_consumer"]],
  ["sync_result", true, ["sync_result_writer"]],
  ["sync_revoke", true, ["api_rw"]],
  ["sync_verify", true, ["api_rw"]],
] satisfies [string, boolean, string[], number?][];

async function syncFunctionPrivileges(session: pg.PoolClient) {
  return (
    await session.query<(typeof EXPECTED_SYNC_FUNCTIONS)[number]>(
      `select proname, case when proname='sync_enqueue_manual' then pronargs else null end as arguments, pg_get_userbyid(proowner) as owner, prosecdef, proconfig,
      array(select (case when is_grantable then 'GRANT OPTION:' else '' end) || case when grantee=0 then 'PUBLIC' else pg_get_userbyid(grantee)::text end
        from aclexplode(coalesce(proacl,acldefault('f',proowner)))
        where privilege_type='EXECUTE' and grantee<>proowner order by 1) as grantees
     from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'sync_') order by proname,pronargs`,
    )
  ).rows;
}
const EXPECTED_SYNC_FUNCTIONS = SYNC_FUNCTIONS.map(
  ([proname, prosecdef, grantees, argumentCount]) => ({
    proname,
    arguments: argumentCount ?? null,
    owner: prosecdef ? "sync_owner" : "migrator",
    prosecdef,
    proconfig: ["search_path=pg_catalog, pg_temp"],
    grantees,
  }),
);

// Name, owner, whether it runs as its owner, and the roles that may call it.
const ASK_FUNCTIONS = [
  ["ask_in_search_forget", "migrator", true, ["jobs_rw"]],
  ["ask_in_search_limit_apply", "access_owner", true, ["api_rw"]],
  ["ask_in_search_project_spent", "migrator", false, ["api_rw"]],
  ["ask_in_search_rate", "migrator", true, ["api_rw"]],
  ["ask_in_search_reserve", "migrator", true, ["api_rw"]],
  ["ask_in_search_search_open", "migrator", false, ["api_rw"]],
  ["ask_in_search_search_spent", "migrator", false, ["api_rw"]],
  ["ask_in_search_settle", "migrator", true, ["api_rw"]],
  ["ask_in_search_since", "migrator", false, ["api_rw"]],
] satisfies [string, string, boolean, string[]][];

it("pins owners, definer flags, search paths and every ask_in_search EXECUTE grantee", async () => {
  await asRole("migrator", async (session) => {
    const { rows } = await session.query(
      `select proname, pg_get_userbyid(proowner) as owner, prosecdef, proconfig,
       array(select case when grantee=0 then 'PUBLIC' else pg_get_userbyid(grantee)::text end
         from aclexplode(coalesce(proacl,acldefault('f',proowner)))
         where privilege_type='EXECUTE' and grantee<>proowner order by 1) as grantees
       from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'ask_in_search_')
       order by proname`,
    );
    expect(rows).toEqual(
      ASK_FUNCTIONS.map(([proname, owner, prosecdef, grantees]) => ({
        proname,
        owner,
        prosecdef,
        proconfig: ["search_path=pg_catalog, pg_temp"],
        grantees,
      })),
    );
  });
});

it("pins owners, definer flags, search paths and every sync EXECUTE grantee", async () => {
  await asRole("migrator", async (session) => {
    expect(await syncFunctionPrivileges(session)).toEqual(
      EXPECTED_SYNC_FUNCTIONS,
    );
    expect(
      (
        await session.query(
          `select role, has_schema_privilege(role,'public','USAGE') as usage,
       has_schema_privilege(role,'public','CREATE') as create from unnest(array['sync_grant_consumer','sync_result_writer']) role order by role`,
        )
      ).rows,
    ).toEqual([
      { role: "sync_grant_consumer", usage: true, create: false },
      { role: "sync_result_writer", usage: true, create: false },
    ]);
  });
});

it("detects table, column and PUBLIC function privilege drift transactionally", async () => {
  await asRole("migrator", async (session) => {
    await session.query(
      "grant select on public.sync_admission to access_owner",
    );
    expect(await syncTablePrivileges(session, "sync_admission")).toContainEqual(
      { role: "access_owner", privilege: "SELECT", grantable: false },
    );
    await session.query("grant select on public.sync_admission to jobs_rw");
    await session.query(
      "grant update(principal) on public.sync_grant to sync_grant_consumer with grant option",
    );
    await session.query(
      "grant select on public.sync_quota to backup_reader with grant option",
    );
    expect(await syncTablePrivileges(session, "sync_admission")).toContainEqual(
      { role: "jobs_rw", privilege: "SELECT", grantable: false },
    );
    expect(await syncTablePrivileges(session, "sync_grant")).toContainEqual({
      role: "sync_grant_consumer",
      privilege: "UPDATE",
      grantable: true,
    });
    expect(await syncTablePrivileges(session, "sync_quota")).toContainEqual({
      role: "backup_reader",
      privilege: "SELECT",
      grantable: true,
    });
    await session.query("set local role sync_owner");
    await session.query(
      "grant execute on function public.sync_verify(boolean,text,text,text,text,text,integer) to api_rw with grant option",
    );
    expect(await syncFunctionPrivileges(session)).not.toEqual(
      EXPECTED_SYNC_FUNCTIONS,
    );
    await session.query(
      "revoke grant option for execute on function public.sync_verify(boolean,text,text,text,text,text,integer) from api_rw",
    );
    expect(await syncFunctionPrivileges(session)).toEqual(
      EXPECTED_SYNC_FUNCTIONS,
    );
    await session.query("reset role");
    await session.query(
      "grant execute on function public.sync_lock() to public",
    );
    expect(await syncFunctionPrivileges(session)).not.toEqual(
      EXPECTED_SYNC_FUNCTIONS,
    );
  });
});

it("pins every sync_owner relation, column, sequence and schema privilege", async () => {
  await asRole("migrator", async (session) => {
    const privileges = () =>
      session.query(`
      select namespace.nspname||'.'||relation.relname as object, privilege,
        has_table_privilege('sync_owner',relation.oid,privilege||' WITH GRANT OPTION') or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES') then has_any_column_privilege('sync_owner',relation.oid,privilege||' WITH GRANT OPTION') else false end as grantable
      from pg_class relation join pg_namespace namespace on namespace.oid=relation.relnamespace
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
      where relation.relkind in ('r','p','v','m','f') and namespace.nspname not in ('pg_catalog','information_schema')
        and not starts_with(namespace.nspname,'pg_') and has_table_privilege('sync_owner',relation.oid,privilege)
      union all
      select namespace.nspname||'.'||relation.relname||'.'||attribute.attname, privilege,
        has_column_privilege('sync_owner',relation.oid,attribute.attnum,privilege||' WITH GRANT OPTION')
      from pg_attribute attribute join pg_class relation on relation.oid=attribute.attrelid
      join pg_namespace namespace on namespace.oid=relation.relnamespace
      cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) privilege
      where relation.relkind in ('r','p','v','m','f') and attribute.attnum>0 and not attribute.attisdropped and namespace.nspname not in ('pg_catalog','information_schema')
        and not starts_with(namespace.nspname,'pg_') and not has_table_privilege('sync_owner',relation.oid,privilege)
        and has_column_privilege('sync_owner',relation.oid,attribute.attnum,privilege)
      union all
      select namespace.nspname||'.'||relation.relname, privilege,
        has_sequence_privilege('sync_owner',relation.oid,privilege||' WITH GRANT OPTION')
      from pg_class relation join pg_namespace namespace on namespace.oid=relation.relnamespace
      cross join unnest(array['SELECT','UPDATE','USAGE']) privilege
      where relation.relkind='S' and has_sequence_privilege('sync_owner',relation.oid,privilege)
      union all
      select nspname, privilege, has_schema_privilege('sync_owner',oid,privilege||' WITH GRANT OPTION')
      from pg_namespace cross join unnest(array['USAGE','CREATE']) privilege
      where nspname not in ('pg_catalog','information_schema') and not starts_with(nspname,'pg_')
        and has_schema_privilege('sync_owner',oid,privilege) order by 1,2`);
    const expected = [
      ["public", "USAGE"],
      ["public.audit_event", "INSERT"],
      ["public.audit_event.id", "SELECT"],
      ["public.audit_event_id_seq", "USAGE"],
      ["public.job_request", "INSERT"],
      ["public.job_request", "SELECT"],
      ["public.run", "SELECT"],
      ["public.run_step", "SELECT"],
      ...[
        "sync_admission",
        "sync_authorization_request",
        "sync_caller",
        "sync_grant",
        "sync_quota",
        "sync_verification",
      ].flatMap((table) =>
        (table === "sync_admission"
          ? ["SELECT", "UPDATE"]
          : table === "sync_caller"
            ? ["DELETE", "INSERT", "SELECT", "UPDATE"]
            : ["INSERT", "SELECT", "UPDATE"]
        ).map((privilege) => ["public." + table, privilege]),
      ),
    ].map(([object, privilege]) => ({ object, privilege, grantable: false }));
    expect((await privileges()).rows).toEqual(expected);
    await session.query("grant update on public.run to sync_owner");
    expect((await privileges()).rows).not.toEqual(expected);
  });
});

const PAGE_DELIVERY_FUNCTIONS = [
  [
    "action_send_continue",
    ["uuid", "uuid"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_continue_over",
    ["text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_continue_problem",
    ["uuid", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_continue_row",
    ["uuid", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_ended",
    ["timestamp with time zone", "uuid"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_enqueue",
    [
      "text",
      "text",
      "text",
      "text",
      "jsonb",
      "text",
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "uuid",
      "text",
      "jsonb",
      "text",
    ],
    true,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "action_send_enqueue",
    [
      "text",
      "text",
      "text",
      "text",
      "jsonb",
      "text",
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "uuid",
      "text",
      "jsonb",
      "text",
      "text",
      "text",
      "text[]",
    ],
    true,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "action_send_enqueue",
    [
      "text",
      "text",
      "text",
      "text",
      "jsonb",
      "text",
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "uuid",
      "text",
      "jsonb",
      "text",
      "text",
      "text",
      "text[]",
      "timestamp with time zone",
      "jsonb",
      "text",
    ],
    true,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "action_send_enqueue",
    [
      "text",
      "text",
      "text",
      "text",
      "jsonb",
      "text",
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "uuid",
      "text",
      "jsonb",
      "text",
      "text",
      "text",
      "text[]",
      "timestamp with time zone",
      "jsonb",
      "text",
      "uuid",
      "integer",
    ],
    true,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "action_send_enqueue",
    [
      "text",
      "text",
      "text",
      "text",
      "jsonb",
      "text",
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "uuid",
      "text",
      "jsonb",
      "text",
      "text",
      "text",
      "text[]",
      "timestamp with time zone",
      "jsonb",
      "text",
      "uuid",
      "integer",
      "boolean",
    ],
    true,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "action_send_enqueue",
    [
      "text",
      "text",
      "text",
      "text",
      "jsonb",
      "text",
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "uuid",
      "text",
      "jsonb",
      "text",
      "text",
      "text",
      "text[]",
      "timestamp with time zone",
      "jsonb",
      "text",
      "uuid",
      "integer",
      "boolean",
      "jsonb",
    ],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_enqueue_guest",
    [
      "uuid",
      "text",
      "text[]",
      "uuid",
      "timestamp with time zone",
      "uuid",
      "text",
      "text",
      "text",
      "text",
      "text",
      "jsonb",
      "jsonb",
    ],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_finish",
    ["uuid", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_finish",
    ["uuid", "text", "text", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_finish",
    ["uuid", "text", "text", "jsonb", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_finish_kept",
    ["uuid", "text", "boolean", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  ["action_send_goes_on", ["jsonb"], false, "pg_catalog, pg_temp", []],
  ["action_send_held", ["uuid"], true, "pg_catalog, pg_temp", []],
  [
    "action_send_keep_effect",
    ["uuid", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_list",
    ["text", "text", "boolean", "timestamp with time zone", "uuid", "integer"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_next",
    [],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_next",
    ["boolean"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_pause",
    ["uuid", "text[]"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw", "sync_grant_consumer"],
  ],
  [
    "action_send_pressed",
    ["text", "text", "uuid", "text", "text", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_recover",
    [],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_release",
    ["uuid", "timestamp with time zone"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_release_changed",
    ["uuid", "timestamp with time zone"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_release_refuse",
    ["uuid", "timestamp with time zone"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  ["action_send_release_wanted", [], true, "pg_catalog, pg_temp", ["api_rw"]],
  [
    "action_send_result_read",
    ["uuid", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  ["action_send_row_drop", [], true, "pg_catalog, pg_temp", []],
  [
    "action_send_row_keep",
    ["uuid", "jsonb", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_row_not_in_data",
    ["uuid"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_row_read",
    ["uuid"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_scope",
    ["uuid", "text", "text", "boolean"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_step",
    ["uuid", "integer"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_steps_keep",
    ["uuid", "text[]"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_steps_read",
    ["uuid"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_take",
    ["uuid", "text", "text", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_take",
    ["uuid", "text", "text", "text", "text", "boolean"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_send_takes_guests",
    ["text", "text", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "action_send_wait",
    [
      "uuid",
      "integer",
      "integer",
      "integer",
      "text",
      "integer",
      "integer",
      "boolean",
      "jsonb",
    ],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  ["action_send_wait_drop", [], true, "pg_catalog, pg_temp", []],
  [
    "action_send_waiting",
    ["text", "text[]"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_send_wake",
    ["uuid"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "action_total_carried",
    ["uuid", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  ["action_total_drop", ["uuid[]"], true, "pg_catalog, pg_temp", ["api_rw"]],
  [
    "action_total_lock",
    ["text", "text", "text", "text", "boolean"],
    false,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "action_total_of_send",
    ["uuid", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_total_reserve",
    ["text", "text", "text", "uuid", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_total_settle",
    ["uuid[]", "uuid"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "action_total_used",
    [
      "text",
      "text",
      "text",
      "text",
      "text",
      "boolean",
      "integer",
      "timestamp with time zone",
    ],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "alert_channel_approve",
    ["uuid", "text", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  ["alert_channel_current", ["jsonb"], true, "pg_catalog, pg_temp", []],
  ["alert_channel_end", ["uuid", "text"], true, "pg_catalog, pg_temp", []],
  [
    "alert_channel_finish",
    ["uuid", "text", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "alert_channel_notice",
    ["text", "text", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "alert_channel_queue",
    ["uuid", "text", "text", "date", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "alert_channel_refused",
    ["uuid", "text", "text", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "alert_channel_release",
    ["uuid"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "alert_channel_take",
    [],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "alert_channel_told",
    ["text", "text", "date", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  ["alert_channel_unsent", ["text"], false, "pg_catalog, pg_temp", []],
  [
    "alert_follow_up_explain",
    [
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "uuid",
      "text",
      "uuid",
      "text",
      "jsonb",
    ],
    true,
    "pg_catalog, public",
    ["api_rw"],
  ],
  [
    "alert_message_approve",
    ["uuid", "text", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "alert_message_finish",
    ["uuid", "text", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  ["alert_message_limit_valid", ["jsonb"], false, "pg_catalog, pg_temp", []],
  [
    "alert_message_queue",
    ["uuid", "text", "text", "date", "uuid[]", "jsonb", "text[]"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "alert_message_release",
    ["uuid"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "alert_message_take",
    [],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "alert_personal_limit",
    ["text", "text", "text", "text", "uuid", "uuid", "jsonb", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "alert_rule_reset",
    ["text", "text", "text", "text", "uuid", "text", "uuid", "uuid", "date"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  ["app_visit_prune", [], true, "pg_catalog, pg_temp", ["jobs_rw"]],
  [
    "app_visit_record",
    [
      "text",
      "text[]",
      "text",
      "text",
      "uuid",
      "text",
      "uuid",
      "text",
      "text[]",
    ],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "app_visit_record_guest",
    ["uuid", "text[]", "uuid", "text", "uuid", "text[]"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "app_work_end",
    ["text", "text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "app_work_set",
    [
      "text",
      "text",
      "text",
      "text[]",
      "text",
      "jsonb",
      "text",
      "text",
      "text",
      "date",
      "integer",
    ],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "app_work_tell",
    [
      "uuid",
      "boolean",
      "text",
      "text",
      "text[]",
      "text[]",
      "integer",
      "integer",
      "uuid",
    ],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "app_work_waiting",
    ["text", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "assistant_request_answer",
    ["uuid", "text", "boolean", "uuid", "uuid", "text[]"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "assistant_request_ask",
    [
      "text",
      "text",
      "text",
      "text",
      "text",
      "text",
      "jsonb",
      "jsonb",
      "uuid",
      "uuid",
      "interval",
      "integer",
    ],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "assistant_request_expire",
    ["text", "integer"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  ["assistant_request_gone", [], true, "pg_catalog, pg_temp", []],
  [
    "declared_fields_problem",
    ["text", "jsonb", "jsonb"],
    false,
    "pg_catalog, public",
    [],
  ],
  [
    "delivery_reconcile",
    ["text", "text"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  ["expire_page_exports", [], true, "pg_catalog, public", ["jobs_rw"]],
  [
    "notification_apply",
    ["uuid", "text", "jsonb"],
    true,
    "pg_catalog, public",
    ["api_rw"],
  ],
  [
    "notification_attach_follow_up",
    ["uuid", "uuid", "uuid"],
    true,
    "pg_catalog, public",
    ["api_rw"],
  ],
  [
    "notification_delivery_approve",
    ["uuid", "uuid[]"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "notification_delivery_finish",
    ["uuid", "text"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "notification_delivery_release",
    ["uuid"],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "notification_delivery_take",
    [],
    true,
    "pg_catalog, pg_temp",
    ["sync_grant_consumer"],
  ],
  [
    "notification_due",
    ["notification_setting", "timestamp with time zone"],
    false,
    "pg_catalog, pg_temp",
    [],
  ],
  [
    "notification_question",
    [
      "uuid",
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "text[]",
      "text",
      "uuid",
    ],
    true,
    "pg_catalog, public",
    ["api_rw"],
  ],
  [
    "notification_queue",
    ["uuid", "text[]"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "notification_read",
    ["text", "uuid", "uuid", "text", "text[]"],
    true,
    "pg_catalog, public",
    ["api_rw"],
  ],
  ["notification_settings_reschedule", [], true, "pg_catalog, pg_temp", []],
  ["notification_timezone_valid", ["text"], false, "pg_catalog", ["PUBLIC"]],
  // The trigger that records each answer a render stores; no role calls it.
  ["page_export_answer", [], true, "pg_catalog, pg_temp", []],
  ["page_export_claim", ["uuid"], true, "pg_catalog, public", ["jobs_rw"]],
  [
    "page_export_fail",
    ["uuid", "text"],
    true,
    "pg_catalog, pg_temp",
    ["jobs_rw"],
  ],
  [
    "page_export_finish",
    ["uuid", "bytea"],
    true,
    "pg_catalog, pg_temp",
    ["jobs_rw"],
  ],
  // Folds a render's note masking into its export's decision; adds tags only.
  [
    "page_export_note_masking",
    ["uuid", "jsonb"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "page_preview_observe_catalog",
    ["bytea", "text[]", "timestamp with time zone"],
    true,
    "pg_catalog, pg_temp",
    ["api_rw"],
  ],
  [
    "record_apply_unchecked",
    [
      "text",
      "text",
      "text[]",
      "text",
      "text",
      "text",
      "text",
      "uuid",
      "text",
      "text",
      "text",
      "uuid",
      "jsonb",
      "jsonb",
      "jsonb",
    ],
    true,
    "pg_catalog, public",
    [],
  ],
  [
    "record_fields_problem",
    ["text", "jsonb", "jsonb"],
    false,
    "pg_catalog, public",
    [],
  ],
] satisfies [string, string[], boolean, string, string[]][];

const EXPECTED_PAGE_DELIVERY_FUNCTIONS = PAGE_DELIVERY_FUNCTIONS.map(
  ([proname, arguments_, prosecdef, path, grantees]) => ({
    proname,
    arguments: arguments_,
    owner: "migrator",
    prosecdef,
    proconfig: [`search_path=${path}`],
    grantees,
  }),
);

async function pageDeliveryFunctionPrivileges(session: pg.PoolClient) {
  return (
    await session.query<(typeof EXPECTED_PAGE_DELIVERY_FUNCTIONS)[number]>(
      `select proname, array(select format_type(argument,null) from unnest(proargtypes) argument) as arguments,
        pg_get_userbyid(proowner) as owner, prosecdef, proconfig,
        array(select (case when is_grantable then 'GRANT OPTION:' else '' end) ||
          case when grantee=0 then 'PUBLIC' else pg_get_userbyid(grantee)::text end
          from aclexplode(coalesce(proacl,acldefault('f',proowner)))
          where privilege_type='EXECUTE' and grantee<>proowner order by 1) as grantees
        from pg_proc where pronamespace='public'::regnamespace and
          (starts_with(proname,'action_send_') or starts_with(proname,'action_total_') or starts_with(proname,'app_visit_') or starts_with(proname,'app_work_') or starts_with(proname,'assistant_request_') or starts_with(proname,'alert_channel_') or starts_with(proname,'alert_message_') or starts_with(proname,'notification_')
          or starts_with(proname,'page_export_') or proname in ('alert_follow_up_explain','alert_personal_limit','alert_rule_reset','record_apply_unchecked','page_preview_observe_catalog','declared_fields_problem','delivery_reconcile','expire_page_exports','record_fields_problem'))
        order by proname,pronargs,proargtypes`,
    )
  ).rows;
}

it("pins every action, alert message, page export and notification function signature and EXECUTE grant", async () => {
  await asRole("migrator", async (session) => {
    expect(await pageDeliveryFunctionPrivileges(session)).toEqual(
      EXPECTED_PAGE_DELIVERY_FUNCTIONS,
    );
  });
});

it.each([
  [
    "action_send",
    [
      ["api_rw", ["SELECT"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  ["action_send_grant", [["backup_reader", ["SELECT"]]]],
  ["action_send_result", [["backup_reader", ["MAINTAIN"]]]],
  ["action_send_row", [["backup_reader", ["MAINTAIN"]]]],
  ["action_send_wait", [["backup_reader", ["MAINTAIN"]]]],
  ["action_total", [["backup_reader", ["SELECT"]]]],
  ["app_visit", [["backup_reader", ["MAINTAIN"]]]],
  // Replaced whole, never changed in place, and in no backup.
  [
    "assistant_choice",
    [
      ["api_rw", ["DELETE", "INSERT", "SELECT"]],
      ["backup_reader", ["MAINTAIN"]],
    ],
  ],
  // Its functions alone write it, and it is in no backup.
  [
    "assistant_request",
    [
      ["api_rw", ["SELECT"]],
      ["backup_reader", ["MAINTAIN"]],
    ],
  ],
  ["app_work", [["backup_reader", ["SELECT"]]]],
  [
    "paused",
    [
      ["access_owner", ["DELETE", "INSERT", "SELECT"]],
      ["api_rw", ["SELECT"]],
      ["backup_reader", ["SELECT"]],
      ["jobs_rw", ["SELECT"]],
    ],
  ],
  [
    "sensitive_role",
    [
      ["access_owner", ["DELETE", "INSERT", "SELECT", "UPDATE"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  [
    "sensitive_holder",
    [
      ["access_owner", ["DELETE", "INSERT", "SELECT", "UPDATE"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  ["delivery_configuration", [["backup_reader", ["SELECT"]]]],
  [
    "action_send_pending",
    [
      ["backup_reader", ["SELECT"]],
      ["sync_grant_consumer", ["SELECT"]],
    ],
  ],
  [
    "page_export",
    [
      ["api_rw", ["DELETE", "INSERT", "SELECT", "UPDATE"]],
      ["backup_reader", ["SELECT"]],
      ["jobs_rw", ["SELECT"]],
    ],
  ],
  [
    "alert_channel_event",
    [
      ["api_rw", ["SELECT"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  [
    "alert_channel_refusal",
    [
      ["api_rw", ["SELECT"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  [
    "alert_message",
    [
      ["api_rw", ["SELECT"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  [
    "alert_message_event",
    [
      ["api_rw", ["SELECT"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  [
    "notification_delivery",
    [
      ["api_rw", ["SELECT"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  [
    "notification_setting",
    [
      ["api_rw", ["INSERT", "SELECT", "UPDATE"]],
      ["backup_reader", ["SELECT"]],
    ],
  ],
  ["record_published", [["jobs_rw", ["SELECT"]]]],
] satisfies [string, [string, string[]][]][])(
  "pins every runtime relation and column privilege on %s",
  async (table, grants) => {
    await asRole("migrator", async (session) => {
      expect(await syncTablePrivileges(session, table)).toEqual(
        grants.flatMap(([role, privileges]) =>
          privileges.map((privilege) => ({
            role,
            privilege,
            grantable: false,
          })),
        ),
      );
    });
  },
);

async function pageDeliveryColumns(
  session: pg.PoolClient,
  table: string,
  role: string,
  privilege: string,
) {
  const result = await session.query<{ column: string }>(
    `select attname::text as column from pg_attribute
      where attrelid=$1::regclass and attnum>0 and not attisdropped
        and has_column_privilege($2,attrelid,attnum,$3) order by attname`,
    [table, role, privilege],
  );
  return result.rows.map((row) => row.column);
}

const ACTION_STATUS_COLUMNS = [
  "action",
  "asked_via",
  "chain_id",
  "continue_until",
  "continued",
  "continues",
  "effect",
  "finished_at",
  "id",
  "paused_name",
  "reason",
  "requested_at",
  "requested_by",
  "requested_by_kind",
  "row_digest",
  "row_not_in_data",
  "started_at",
  "status",
  "step_before",
  "step_counts",
  "step_names",
  "step_now",
  "waits",
  "wakes_at",
  "wrote",
];

it("limits action status readers and renderer writes to their exact columns", async () => {
  await asRole("migrator", async (session) => {
    expect(
      await pageDeliveryColumns(session, "action_send", "api_rw", "SELECT"),
    ).toEqual(ACTION_STATUS_COLUMNS);
    expect(
      await pageDeliveryColumns(session, "paused", "jobs_rw", "SELECT"),
    ).toEqual(["name"]);
    expect(
      await pageDeliveryColumns(session, "page_export", "jobs_rw", "SELECT"),
    ).toEqual(["expires_at", "id", "status"]);
    expect(
      await pageDeliveryColumns(session, "page_export", "jobs_rw", "UPDATE"),
    ).toEqual([]);
    expect(
      await pageDeliveryColumns(session, "page_export", "api_rw", "UPDATE"),
    ).toEqual(["bearer_digest", "bearer_expires_at", "grant_digest"]);
    // The API never inserts the columns the page_export_answer trigger owns,
    // nor run state, the file or the timestamps.
    expect(
      await pageDeliveryColumns(session, "page_export", "api_rw", "INSERT"),
    ).toEqual([
      "block",
      "connection",
      "datasets",
      "filters",
      "format",
      "id",
      "page",
      "parameter",
      "requested_by",
      "required_filters",
      "theme",
      "width",
      "window_width",
    ]);
  });
});

it.each([
  "update public.page_export set grant_digest=null where false",
  "update public.page_export set bearer_digest=null where false",
  "update public.page_export set status='running' where false",
  "update public.page_export set file=null where false",
])("denies direct renderer mutation with jobs_rw: %s", async (statement) => {
  await expect(
    asRole("jobs_rw", (session) => session.query(statement)),
  ).rejects.toMatchObject({ code: "42501" });
});

it("lets jobs read only the observed preview dependencies and refuses receipt writes", async () => {
  await expect(
    asRole("jobs_rw", (session) =>
      session.query(
        "select token_digest,catalog_datasets from page_preview_catalog_scope limit 0",
      ),
    ),
  ).resolves.toBeDefined();
  for (const statement of [
    "update page_preview_catalog_scope set catalog_datasets='{}' where false",
    "delete from page_preview_catalog_scope where false",
    "select page_preview_observe_catalog(null,'{}',now())",
  ])
    await expect(
      asRole("jobs_rw", (session) => session.query(statement)),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  await expect(
    asRole("api_rw", (session) =>
      session.query(
        "update page_preview_catalog_scope set catalog_datasets='{}' where false",
      ),
    ),
  ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
});

it("detects action payload reads, forged grants and widened notification EXECUTE rights", async () => {
  await asRole("migrator", async (session) => {
    await session.query("grant select(fields) on public.action_send to api_rw");
    expect(
      await pageDeliveryColumns(session, "action_send", "api_rw", "SELECT"),
    ).toEqual([...ACTION_STATUS_COLUMNS, "fields"].sort());
    await session.query(
      "grant update(body_digest) on public.action_send_grant to sync_grant_consumer with grant option",
    );
    expect(
      await syncTablePrivileges(session, "action_send_grant"),
    ).toContainEqual({
      role: "sync_grant_consumer",
      privilege: "UPDATE",
      grantable: true,
    });
    await session.query(
      "grant execute on function public.notification_delivery_take() to jobs_rw with grant option",
    );
    expect(await pageDeliveryFunctionPrivileges(session)).not.toEqual(
      EXPECTED_PAGE_DELIVERY_FUNCTIONS,
    );
    await session.query(
      "revoke execute on function public.notification_delivery_take() from jobs_rw",
    );
    expect(await pageDeliveryFunctionPrivileges(session)).toEqual(
      EXPECTED_PAGE_DELIVERY_FUNCTIONS,
    );
    await session.query(
      "grant execute on function public.page_export_claim(uuid) to public",
    );
    expect(await pageDeliveryFunctionPrivileges(session)).not.toEqual(
      EXPECTED_PAGE_DELIVERY_FUNCTIONS,
    );
    expect((await session.query(GRANTS_TO_PUBLIC)).rows).toContainEqual({
      object: "page_export_claim(uuid)",
      privilege_type: "EXECUTE",
    });
  });
});

describe("the policy tag lineage records and publish intents (wave 4c round 5)", () => {
  const ROLES_CHECKED = [
    "api_rw",
    "jobs_rw",
    "audit_writer",
    "sync_grant_consumer",
    "sync_result_writer",
  ];
  const RIGHTS = `select role, privilege from unnest($2::text[]) role
    cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) privilege
    where has_table_privilege(role,$1,privilege)
       or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES')
          then has_any_column_privilege(role,$1,privilege) else false end
    order by role, privilege`;
  const LINEAGE = [
    "policy_tag_lineage",
    "policy_tag_lineage_column",
    "policy_tag_lineage_flag",
  ];

  it.each(LINEAGE)(
    "lets api_rw and jobs_rw only read %s; jobs writes through policy_tag_lineage_record; the sync lane gets nothing",
    async (table) => {
      const { rows } = await asRole("migrator", (session) =>
        session.query(RIGHTS, [table, ROLES_CHECKED]),
      );
      expect(rows).toEqual([
        { role: "api_rw", privilege: "SELECT" },
        { role: "jobs_rw", privilege: "SELECT" },
      ]);
    },
  );

  it("lets api_rw and jobs_rw only read publish_intent; jobs writes through publish_intent_record (round 6 L3); the sync lane gets nothing", async () => {
    const { rows } = await asRole("migrator", (session) =>
      session.query(RIGHTS, ["publish_intent", ROLES_CHECKED]),
    );
    expect(rows).toEqual([
      { role: "api_rw", privilege: "SELECT" },
      { role: "jobs_rw", privilege: "SELECT" },
    ]);
  });

  it.each([
    "policy_tag_lineage_record(uuid,boolean,jsonb,jsonb)",
    "publish_intent_record(uuid,uuid,timestamptz)",
    "publish_intent_abandon(uuid,uuid,timestamptz)",
  ])(
    "gives %s to jobs_rw alone, as a security definer owned by migrator with a pinned search_path",
    async (signature) => {
      const { rows } = await asRole("migrator", (session) =>
        session.query<{
          role: string;
          definer: boolean;
          owner: string;
          config: string[];
        }>(
          `select role, p.prosecdef as definer, pg_get_userbyid(p.proowner) as owner, p.proconfig as config
             from pg_proc p
             cross join unnest($1::text[] || array['public']) role
            where p.oid = $2::regprocedure
              and case when role = 'public'
                       then exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                     where a.grantee = 0 and a.privilege_type = 'EXECUTE')
                       else has_function_privilege(role, p.oid, 'EXECUTE') end
            order by role`,
          [ROLES_CHECKED, `public.${signature}`],
        ),
      );
      expect(rows).toEqual([
        {
          role: "jobs_rw",
          definer: true,
          owner: "migrator",
          config: ["search_path=pg_catalog, public"],
        },
      ]);
    },
  );

  const LINEAGE_RECORD =
    "select policy_tag_lineage_record($1, true, $2::jsonb, $3::jsonb)";
  const FLAGS = JSON.stringify([
    {
      node_id: "dbt_column:dim_customers.email",
      tags: ["pii"],
      detail: {
        pii: {
          code: "policy_tags.lineage_untagged",
          origin: "raw_column:shop.customers.email",
          suggestion: "Declare pii.",
        },
      },
    },
  ]);
  const COLUMNS = JSON.stringify([
    { node_id: "dbt_column:dim_customers.email", tags: [], unfit: [] },
  ]);

  /** A running chain run with a passed dbt build, in a session that holds no lock for it. */
  async function runningRun(session: pg.PoolClient): Promise<string> {
    const run = (
      await session.query<{ id: string }>(INSERT_RUN, [
        "chain",
        "manual",
        "lineage-writer",
        "running",
      ])
    ).rows[0]?.id;
    if (run === undefined) throw new Error("no run");
    await session.query(INSERT_RUN_STEP, [
      run,
      "dbt build",
      "dbt_build",
      "passed",
    ]);
    return run;
  }

  /**
   * As runningRun, in a session that holds the build lock and the run's
   * lock, in a transaction that names the run's policy_tag_lineage step
   * unless `step` is false.
   */
  async function runningBuild(
    session: pg.PoolClient,
    step: string | false = "policy_tag_lineage",
  ): Promise<string> {
    const run = await runningRun(session);
    await session.query(
      "select pg_advisory_xact_lock(hashtext('metrics_book.build')::bigint)",
    );
    await session.query(
      "select pg_advisory_xact_lock(hashtext('metrics_book.run'), hashtext($1::text))",
      [run],
    );
    if (step !== false)
      await session.query("select set_config('metrics_book.step', $1, true)", [
        `${step}:${run}`,
      ]);
    return run;
  }

  it("refuses jobs_rw a direct insert, update or delete of a lineage record, and an update or delete of an intent", async () => {
    for (const statement of [
      "insert into policy_tag_lineage (run_id, declares_tags, flagged) values (gen_random_uuid(), false, 0)",
      `insert into policy_tag_lineage_flag (run_id, node_id, tags, detail) values (gen_random_uuid(), 'dbt_column:a.b', '["pii"]', '{}')`,
      "insert into policy_tag_lineage_column (run_id, node_id, tags, unfit) values (gen_random_uuid(), 'dbt_column:a.b', '[]', '[]')",
      "update policy_tag_lineage set declares_tags = false",
      "delete from policy_tag_lineage",
      "update policy_tag_lineage_column set tags = '[]'",
      "delete from policy_tag_lineage_flag",
      "update publish_intent set requested_at = now()",
      "delete from publish_intent",
      "insert into publish_intent (run_id, requested_at) select id, now() from run limit 1",
    ])
      await expect(
        asRole("jobs_rw", (session) => session.query(statement)),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it("records the running build's lineage once, and refuses a second record", async () => {
    await asRole("jobs_rw", async (session) => {
      const run = await runningBuild(session);
      await session.query(LINEAGE_RECORD, [run, FLAGS, COLUMNS]);
      const recorded = await session.query(
        "select l.declares_tags, l.flagged, (select count(*)::int from policy_tag_lineage_flag where run_id = l.run_id) as flags, (select count(*)::int from policy_tag_lineage_column where run_id = l.run_id) as columns from policy_tag_lineage l where l.run_id = $1",
        [run],
      );
      expect(recorded.rows).toEqual([
        { declares_tags: true, flagged: 1, flags: 1, columns: 1 },
      ]);
      await expect(
        session.query(LINEAGE_RECORD, [run, "[]", "[]"]),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });

  it("refuses a run whose session holds no lock for it, a published run and a failed build", async () => {
    // Another job sharing the jobs role, or a rollback target from before 0095.
    await asRole("jobs_rw", async (session) => {
      const run = await runningRun(session);
      await expect(
        session.query(LINEAGE_RECORD, [run, "[]", "[]"]),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
    for (const [kind, status] of [
      ["publish", "passed"],
      ["dbt_build", "failed"],
    ] as const)
      await asRole("jobs_rw", async (session) => {
        const run = await runningBuild(session);
        await session.query(INSERT_RUN_STEP, [run, kind, kind, status]);
        await expect(
          session.query(LINEAGE_RECORD, [run, "[]", "[]"]),
        ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
      });
  });

  it("refuses a record from a transaction that does not name the run's own policy_tag_lineage step (round 6 L3)", async () => {
    for (const step of [false, "catalog", "policy_tag_lineage_x"] as const)
      await asRole("jobs_rw", async (session) => {
        const run = await runningBuild(session, step);
        await expect(
          session.query(LINEAGE_RECORD, [run, "[]", "[]"]),
        ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
      });
    // Another run's step.
    await asRole("jobs_rw", async (session) => {
      const run = await runningBuild(session, false);
      await session.query("select set_config('metrics_book.step', $1, true)", [
        `policy_tag_lineage:${randomUUID()}`,
      ]);
      await expect(
        session.query(LINEAGE_RECORD, [run, "[]", "[]"]),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });

  const INTENT = "select publish_intent_record($1, $2, $3::timestamptz)";
  const ABANDON = "select publish_intent_abandon($1, $2, $3::timestamptz)";
  // The server's own clock, read in the statement: every passed step another
  // test committed started before it, so the intent is later (round 7 L1).
  const INTENT_NOW = "select publish_intent_record($1, $2, clock_timestamp())";
  const intents = (session: pg.PoolClient, run: string) =>
    session
      .query<{ n: number }>(
        "select count(*)::int as n from publish_intent where run_id = $1",
        [run],
      )
      .then(({ rows }) => rows[0]?.n);
  const intentAt = async (session: pg.PoolClient, run: string) => {
    const at = (
      await session.query<{ at: string }>(
        "select requested_at::text as at from publish_intent where run_id = $1 order by requested_at desc limit 1",
        [run],
      )
    ).rows[0]?.at;
    if (at === undefined) throw new Error("no intent");
    return at;
  };

  it("records an intent for the running publish that holds its locks, and abandons it until the run records a switch (round 6 L1, L3)", async () => {
    await asRole("jobs_rw", async (session) => {
      const run = await runningBuild(session, false);
      await session.query(INTENT_NOW, [run, run]);
      expect(await intents(session, run)).toBe(1);
      const at = await intentAt(session, run);
      await session.query(ABANDON, [run, run, at]);
      expect(await intents(session, run)).toBe(0);
      // Once the run records a passed switch its intent is never removed.
      await session.query(INTENT, [run, run, at]);
      await session.query(INSERT_RUN_STEP, [
        run,
        "publish",
        "publish",
        "passed",
      ]);
      await session.query(ABANDON, [run, run, at]);
      expect(await intents(session, run)).toBe(1);
    });
  });

  it("refuses an intent for a target the run ledger does not hold, before any switch (round 6 L1)", async () => {
    await asRole("jobs_rw", async (session) => {
      const run = await runningBuild(session, false);
      await expect(
        session.query(INTENT_NOW, [run, randomUUID()]),
      ).rejects.toMatchObject({ code: "P0002" });
    });
  });

  it("refuses an intent whose time is not later than the newest passed publish or rollback step, so a backward clock step cannot hide a switch (round 7 security L1)", async () => {
    for (const kind of ["publish", "rollback"] as const)
      await asRole("jobs_rw", async (session) => {
        const run = await runningBuild(session, false);
        const served = (
          await session.query<{ at: string }>(
            `insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail)
               values ($1::uuid, $2, $2, clock_timestamp(), 12, 'passed', jsonb_build_object('run_id', $1::text))
             returning started_at::text as at`,
            [run, kind],
          )
        ).rows[0]?.at;
        if (served === undefined) throw new Error("no step");
        // The served step's own time, an earlier one, and no time at all.
        for (const [statement, at] of [
          [INTENT, served],
          [
            "select publish_intent_record($1, $2, $3::timestamptz - interval '1 second')",
            served,
          ],
          [INTENT, null],
        ] as const) {
          await session.query("savepoint stale");
          await expect(
            session.query(statement, [run, run, at]),
          ).rejects.toMatchObject({ code: "22023" });
          await session.query("rollback to savepoint stale");
        }
        expect(await intents(session, run)).toBe(0);
      });
    // A bench run's step is never served, so it does not bound an intent.
    await asRole("jobs_rw", async (session) => {
      const run = await runningBuild(session, false);
      const bench = (
        await session.query<{ id: string }>(
          "insert into run (job, trigger, git_sha, status, scale) values ('bench', 'bench', 'intent-writer', 'passed', 1) returning id",
        )
      ).rows[0]?.id;
      await session.query(
        `insert into run_step (run_id, name, kind, started_at, wall_ms, status)
           values ($1, 'publish', 'publish', clock_timestamp() + interval '1 hour', 12, 'passed')`,
        [bench],
      );
      await session.query(INTENT_NOW, [run, run]);
      expect(await intents(session, run)).toBe(1);
    });
  });

  it("lets only the run that wrote an intent abandon it (round 7 security L2)", async () => {
    await asRole("jobs_rw", async (session) => {
      const writer = await runningBuild(session, false);
      await session.query(INTENT_NOW, [writer, writer]);
      const at = await intentAt(session, writer);
      expect(
        (
          await session.query<{ by: string }>(
            "select requested_by::text as by from publish_intent where run_id = $1",
            [writer],
          )
        ).rows,
      ).toEqual([{ by: writer }]);
      // A second running run whose locks this session also holds, such as a
      // stale run left by a crash, cannot clear the first run's intent.
      const other = await runningRun(session);
      await session.query(
        "select pg_advisory_xact_lock(hashtext('metrics_book.run'), hashtext($1::text))",
        [other],
      );
      await session.query(ABANDON, [other, writer, at]);
      expect(await intents(session, writer)).toBe(1);
      await session.query(ABANDON, [writer, writer, at]);
      expect(await intents(session, writer)).toBe(0);
    });
  });

  it("refuses an intent or an abandon from a session that holds no lock for the run, or for a finished run", async () => {
    for (const statement of [INTENT, ABANDON])
      await asRole("jobs_rw", async (session) => {
        const run = await runningRun(session);
        await expect(
          session.query(statement, [run, run, new Date().toISOString()]),
        ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
      });
    await asRole("jobs_rw", async (session) => {
      const finished = (
        await session.query<{ id: string }>(INSERT_RUN, [
          "chain",
          "manual",
          "intent-writer",
          "passed",
        ])
      ).rows[0]?.id;
      if (finished === undefined) throw new Error("no run");
      await session.query(
        "select pg_advisory_xact_lock(hashtext('metrics_book.build')::bigint)",
      );
      await session.query(
        "select pg_advisory_xact_lock(hashtext('metrics_book.run'), hashtext($1::text))",
        [finished],
      );
      await expect(
        session.query(INTENT, [finished, finished, new Date().toISOString()]),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });
});

it.each([
  "team_alert_rule",
  "team_alert_change",
  "team_alert_mute",
  "team_alert_editor",
  "team_alert_editor_set",
])("keeps %s writes behind definer functions", async (table) => {
  await asRole("migrator", async (session) => {
    const result = await session.query(
      `select role,privilege from unnest(array['api_rw','backup_reader','jobs_rw','audit_writer','sync_grant_consumer']) role cross join unnest(array['SELECT','INSERT','UPDATE','DELETE']) privilege where has_table_privilege(role,$1,privilege) order by role,privilege`,
      [table],
    );
    expect(result.rows).toEqual([
      { role: "api_rw", privilege: "SELECT" },
      { role: "backup_reader", privilege: "SELECT" },
    ]);
  });
});
