import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  postgresContainerId,
  removeDatabase,
  roleUrl,
  startDatabase,
  superuserUrl,
  useOwnServer,
  warehouseReaderUrl,
} from "../../test/database.js";
import { migrateDatabase } from "./migrate.js";

const SYNC_ROLES = [
  "sync_grant_consumer",
  "sync_result_writer",
  "warehouse_export_reader",
] as const;
const admin = new pg.Client({ connectionString: superuserUrl() });
const script = new URL(
  "../../../../stack/postgres/init/03_sync_roles.sql",
  import.meta.url,
);
const password = randomBytes(32).toString("hex");

beforeAll(() => admin.connect());
afterAll(async () => {
  try {
    await admin.query(`alter role sync_grant_consumer nologin password null;
      alter role sync_result_writer nologin password null;
      alter role warehouse_export_reader nologin password null`);
  } finally {
    await admin.end();
  }
});

async function connect<T>(
  url: string,
  work: (client: pg.Client) => Promise<T>,
) {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end();
  }
}

function syncUrl(role: (typeof SYNC_ROLES)[number], database: string): string {
  const url = new URL(superuserUrl());
  url.username = role;
  url.password = password;
  url.pathname = database;
  return url.href;
}

function provision(): void {
  const result = spawnSync(
    "docker",
    [
      "exec",
      postgresContainerId(),
      "psql",
      "--no-psqlrc",
      "--no-password",
      "--username=postgres",
      "--dbname=metrics_book",
      "--set=ON_ERROR_STOP=1",
      "--file=/docker-entrypoint-initdb.d/03_sync_roles.sql",
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
}

it("the real first-start chain creates three inert identities with no memberships", async () => {
  expect(
    (
      await admin.query(
        `select rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb,
       rolcreaterole, rolreplication, rolbypassrls
     from pg_roles where rolname = any($1) order by rolname`,
        [SYNC_ROLES],
      )
    ).rows,
  ).toEqual(
    SYNC_ROLES.map((rolname) => ({
      rolname,
      rolcanlogin: false,
      rolinherit: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
    })),
  );
  expect(
    (
      await admin.query(
        `select count(*) from pg_auth_members
     where member = any(select oid from pg_roles where rolname = any($1))
        or roleid = any(select oid from pg_roles where rolname = any($1))`,
        [SYNC_ROLES],
      )
    ).rows,
  ).toEqual([{ count: "0" }]);
  expect(
    (
      await admin.query(
        "select count(*) from pg_authid where rolname = any($1) and rolpassword is not null",
        [SYNC_ROLES],
      )
    ).rows,
  ).toEqual([{ count: "0" }]);
  for (const role of SYNC_ROLES)
    await expect(
      connect(syncUrl(role, "metrics_book"), (client) =>
        client.query("select 1"),
      ),
    ).rejects.toMatchObject({ code: "28P01" });
});

it.each(["sync_owner", "chain_owner"])(
  "provisions %s as a restricted NOLOGIN function owner only migrator can assume",
  async (owner) => {
    expect(
      (
        await admin.query(
          `select rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
    has_schema_privilege(rolname,'public','CREATE') as create_schema from pg_roles where rolname=$1`,
          [owner],
        )
      ).rows,
    ).toEqual([
      {
        rolcanlogin: false,
        rolinherit: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
        create_schema: false,
      },
    ]);
    expect(
      (
        await admin.query(
          `select pg_get_userbyid(member) as member, admin_option, inherit_option, set_option
    from pg_auth_members where roleid=$1::regrole`,
          [owner],
        )
      ).rows,
    ).toEqual([
      {
        member: "migrator",
        admin_option: false,
        inherit_option: false,
        set_option: true,
      },
    ]);
  },
);

it("replays as an operator without changing any role, password or membership", async () => {
  // The synthetic fixture alone enables logins. Passwords enter psql through
  // its environment, never a command argument or echoed SQL literal.
  const enabled = spawnSync(
    "docker",
    [
      "exec",
      "--interactive",
      "--env",
      "SYNC_TEST_PASSWORD",
      postgresContainerId(),
      "psql",
      "--no-psqlrc",
      "--no-password",
      "--username=postgres",
      "--dbname=metrics_book",
      "--set=ON_ERROR_STOP=1",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, SYNC_TEST_PASSWORD: password },
      input: `\\getenv password SYNC_TEST_PASSWORD
alter role sync_grant_consumer login password :'password';
alter role sync_result_writer login password :'password';
alter role warehouse_export_reader login password :'password';
`,
    },
  );
  expect(enabled.status).toBe(0);
  // Keep password comparisons inside Postgres; only equality leaves the server.
  await admin.query("create temp table sync_roles_before as table pg_authid");
  await admin.query(
    "create temp table sync_members_before as table pg_auth_members",
  );
  try {
    provision();
    provision();
    expect(
      (
        await admin.query(
          `select not exists (
         select from pg_authid as actual full join sync_roles_before as previous using (oid)
         where to_jsonb(actual) is distinct from to_jsonb(previous)
       ) as roles_unchanged, not exists (
         select from pg_auth_members as actual full join sync_members_before as previous using (oid)
         where to_jsonb(actual) is distinct from to_jsonb(previous)
       ) as memberships_unchanged`,
        )
      ).rows,
    ).toEqual([{ roles_unchanged: true, memberships_unchanged: true }]);
  } finally {
    await admin.query("drop table sync_roles_before, sync_members_before");
  }
});

it("does not rewrite database ACLs when CONNECT is already present", async () => {
  const snapshot = () =>
    admin.query(
      "select xmin from pg_database where datname = any($1) order by datname",
      [["metrics_book", "warehouse"]],
    );
  const before = (await snapshot()).rows;
  provision();
  expect((await snapshot()).rows).toEqual(before);
});

it("CONNECT permits only the intended database and no database or schema creation", async () => {
  // The restore sandbox has its own server, so no sync role can reach it here.
  const databases = await admin.query<{ datname: string }>(
    "select datname from pg_database",
  );
  expect(databases.rows.map((row) => row.datname)).not.toContain(
    "restore_sandbox",
  );
  for (const role of SYNC_ROLES) {
    const intended =
      role === "warehouse_export_reader" ? "warehouse" : "metrics_book";
    for (const database of [
      "metrics_book",
      "warehouse",
      "warehouse_benchmark",
      "postgres",
      "template1",
    ]) {
      const attempt = connect(syncUrl(role, database), async (client) => {
        expect((await client.query("select current_user")).rows).toEqual([
          { current_user: role },
        ]);
        for (const query of [
          "create schema sync_forbidden",
          "create table public.sync_forbidden (id integer)",
          "create temp table sync_forbidden (id integer)",
          "create database sync_forbidden",
          "create role sync_forbidden",
          "set role migrator",
          "set role warehouse",
          "set role warehouse_reader",
          "set role jobs_rw",
          "set role audit_writer",
          "set role api_rw",
          "set role access_owner",
          "set role sync_owner",
          "set role chain_owner",
        ]) {
          await expect(client.query(query), query).rejects.toMatchObject({
            code: "42501",
          });
        }
      });
      if (database === intended) await attempt;
      else
        await expect(attempt, `${role} on ${database}`).rejects.toMatchObject({
          code: "42501",
        });
    }
  }
});

it("the consumer can read only the pending actions view and neither app identity can write relations", async () => {
  for (const role of ["sync_grant_consumer", "sync_result_writer"] as const) {
    await connect(syncUrl(role, "metrics_book"), async (client) => {
      for (const query of [
        "select * from action_send",
        "select * from action_send_grant",
        "select * from audit_event",
        "select * from run",
        "select * from session",
        "select * from catalog_node",
        "insert into audit_event default values",
        "update audit_event set action = 'forbidden'",
        "delete from audit_event",
        "select * from pg_stat_statements",
        "select * from pg_stat_statements(true)",
      ])
        await expect(client.query(query), query).rejects.toMatchObject({
          code: "42501",
        });
      expect(
        (
          await client.query(
            `select n.nspname as schema, c.relname as relation, c.relkind as kind,
                    has_table_privilege(current_user, c.oid, 'SELECT') as readable,
                    has_table_privilege(current_user, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
                      or has_any_column_privilege(current_user, c.oid, 'INSERT,UPDATE,REFERENCES') as writable
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname !~ '^pg_' and n.nspname != 'information_schema'
               and c.relkind in ('r','p','v','m','S')
               and (has_table_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
                    or has_any_column_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
             order by n.nspname, c.relname`,
          )
        ).rows,
      ).toEqual(
        role === "sync_grant_consumer"
          ? [
              {
                schema: "public",
                relation: "action_send_pending",
                kind: "v",
                readable: true,
                writable: false,
              },
            ]
          : [],
      );
    });
  }
});

it("the export reader has no raw, retained-run or served-view access and owns nothing", async () => {
  const ownerUrl = new URL(roleUrl("warehouse"));
  ownerUrl.pathname = "warehouse";
  await connect(ownerUrl.href, async (owner) => {
    try {
      await owner.query(
        "create schema sync_raw_probe; create schema sync_run_probe; create schema sync_served_probe",
      );
      await owner.query(
        "create table sync_raw_probe.orders (id integer); create table sync_run_probe.orders (id integer)",
      );
      await owner.query(
        "create view sync_served_probe.orders as select * from sync_run_probe.orders",
      );
      await owner.query(
        "grant usage on schema sync_served_probe to warehouse_reader; grant select on sync_served_probe.orders to warehouse_reader",
      );
      await connect(warehouseReaderUrl(), async (reader) => {
        expect(
          (await reader.query("select * from sync_served_probe.orders")).rows,
        ).toEqual([]);
      });
      await connect(
        syncUrl("warehouse_export_reader", "warehouse"),
        async (reader) => {
          for (const query of [
            "select * from sync_raw_probe.orders",
            "select * from sync_run_probe.orders",
            "select * from sync_served_probe.orders",
            "insert into sync_run_probe.orders values (1)",
            "alter table sync_run_probe.orders add column forbidden integer",
            "drop schema sync_raw_probe cascade",
            "create table sync_run_probe.forbidden (id integer)",
          ])
            await expect(reader.query(query), query).rejects.toMatchObject({
              code: "42501",
            });
          expect(
            (
              await reader.query(
                `select nspname as name from pg_namespace where nspowner = current_user::regrole
           union all select relname from pg_class where relowner = current_user::regrole
           union all select datname from pg_database where datdba = current_user::regrole`,
              )
            ).rows,
          ).toEqual([]);
          expect(
            (
              await reader.query(
                `select count(*) from pg_class inner join pg_namespace on pg_namespace.oid = pg_class.relnamespace
         where pg_namespace.nspname !~ '^pg_' and pg_namespace.nspname != 'information_schema'
         and pg_class.relkind in ('r','p','v','m','S') and (
           has_table_privilege(current_user, pg_class.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
           or has_any_column_privilege(current_user, pg_class.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))`,
              )
            ).rows,
          ).toEqual([{ count: "0" }]);
        },
      );
    } finally {
      await owner.query(
        "drop schema if exists sync_raw_probe, sync_run_probe, sync_served_probe cascade",
      );
    }
  });
});

it.each([
  ["metrics_book", "sync_grant_consumer"],
  ["warehouse", "warehouse_export_reader"],
] as const)(
  "no default ACL names any sync identity in %s",
  async (database, role) => {
    await connect(syncUrl(role, database), async (client) => {
      expect(
        (
          await client.query(
            `select count(*) from pg_default_acl where
             defaclrole in (select oid from pg_roles where rolname = any($1))
             or exists (select from aclexplode(defaclacl) as acl
               inner join pg_roles on pg_roles.oid in (acl.grantee, acl.grantor)
               where pg_roles.rolname = any($1))`,
            [SYNC_ROLES],
          )
        ).rows,
      ).toEqual([{ count: "0" }]);
    });
  },
);

it.each([
  "alter role sync_owner login",
  "alter role sync_owner superuser",
  "alter role sync_owner inherit",
  "alter role sync_owner in database warehouse set search_path=pg_catalog",
  "grant sync_owner to api_rw",
  "grant api_rw to sync_owner",
  "grant sync_owner to migrator with admin true",
  "grant sync_owner to migrator with inherit true",
  "grant sync_owner to migrator with set false",
  "alter role chain_owner login",
  "alter role chain_owner inherit",
  "grant chain_owner to api_rw",
  "grant jobs_rw to chain_owner",
  "grant chain_owner to migrator with inherit true",
  "alter role sync_result_writer superuser",
  "alter role sync_result_writer createdb",
  "alter role sync_result_writer createrole",
  "alter role sync_result_writer replication",
  "alter role sync_result_writer bypassrls",
  "alter role sync_result_writer inherit",
  "alter role sync_result_writer set search_path = pg_catalog",
  "alter role sync_result_writer in database warehouse set search_path = pg_catalog",
  "alter role sync_grant_consumer bypassrls",
  "alter role warehouse_export_reader superuser",
  "grant warehouse to sync_result_writer",
  "grant sync_result_writer to jobs_rw",
  "alter database warehouse_benchmark owner to sync_result_writer",
  "create schema sync_owned_probe authorization sync_result_writer",
  "create table public.sync_owned_probe (id integer); alter table public.sync_owned_probe owner to sync_result_writer",
])(
  "refuses incompatible provisioning without repairing it: %s",
  async (change) => {
    await admin.query("begin");
    try {
      await admin.query(change);
      await expect(
        admin.query(readFileSync(script, "utf8")),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await admin.query("rollback");
    }
  },
);

it("migrator and runtime sessions cannot provision roles even on an initialized cluster", async () => {
  for (const role of [
    "migrator",
    "api_rw",
    "jobs_rw",
    "audit_writer",
  ] as const) {
    await connect(roleUrl(role), async (client) => {
      try {
        await expect(
          client.query(readFileSync(script, "utf8")),
        ).rejects.toMatchObject({ code: "42501" });
      } finally {
        await client.query("rollback");
      }
      await expect(
        client.query("create role sync_forbidden"),
      ).rejects.toMatchObject({ code: "42501" });
    });
  }
});

it("an unprovisioned existing cluster fails closed instead of letting migrator create identities", async () => {
  // Worker and isolated databases of other runs on the shared stack grant this
  // role, so it cannot be dropped there; the probe drops it on its own server.
  useOwnServer("syncroles");
  try {
    startDatabase();
    await migrateDatabase(roleUrl("migrator"));
    const own = new pg.Client({ connectionString: superuserUrl() });
    await own.connect();
    try {
      // Readiness must not recreate the identity while this fixture is missing.
      await own.query(
        "select pg_advisory_lock(hashtextextended('metrics_book.provision.sync_roles',0))",
      );
      try {
        // Remove only 0038's ACL dependencies to test missing-role provisioning.
        await own.query(
          "revoke usage on schema public from sync_result_writer",
        );
        await own.query(
          "revoke execute on function public.sync_result(uuid,text,integer,integer,integer) from sync_result_writer",
        );
        await own.query(
          "revoke connect on database metrics_book from sync_result_writer; drop role sync_result_writer",
        );
        await connect(roleUrl("migrator"), async (migrator) => {
          await expect(
            migrator.query(
              "grant usage on schema public to sync_result_writer",
            ),
          ).rejects.toMatchObject({ code: "42704" });
          await expect(
            migrator.query("create role sync_result_writer"),
          ).rejects.toMatchObject({ code: "42501" });
        });
      } finally {
        await own.query(
          "select pg_advisory_unlock(hashtextextended('metrics_book.provision.sync_roles',0))",
        );
        provision();
        await own.query("grant usage on schema public to sync_result_writer");
        await own.query(
          "grant execute on function public.sync_result(uuid,text,integer,integer,integer) to sync_result_writer",
        );
      }
      expect(
        (
          await own.query(
            "select rolcanlogin from pg_roles where rolname = 'sync_result_writer'",
          )
        ).rows,
      ).toEqual([{ rolcanlogin: false }]);
    } finally {
      await own.end();
    }
  } finally {
    try {
      removeDatabase();
    } finally {
      useOwnServer(undefined);
    }
  }
}, 240_000);

it("refuses migration 0039 before any grants when sync_owner is missing", async () => {
  await admin.query("begin");
  try {
    await admin.query("alter role sync_owner rename to sync_owner_missing");
    const migration = readFileSync(
      new URL("../../drizzle/0039_sync_owner.sql", import.meta.url),
      "utf8",
    );
    await expect(admin.query(migration)).rejects.toMatchObject({
      code: "42704",
      message: "Provision sync_owner before migrating",
    });
  } finally {
    await admin.query("rollback");
  }
});
