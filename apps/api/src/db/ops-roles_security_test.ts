import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { get } from "node:http";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { beforeAll, expect, it } from "vitest";
import { parse } from "yaml";
import {
  type OpsRole,
  opsRoleUrl,
  restoreAdminUrl,
  postgresContainerId,
  postgresExporterUrl,
  preparePostgresExporter,
  roleUrl,
  warehouseReaderUrl,
} from "../../test/database.js";

beforeAll(preparePostgresExporter, 60_000);

async function connect<T>(
  connectionString: string,
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end();
  }
}

function databaseUrl(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = database;
  return url.href;
}

it("dev passwords and production compose include every maintenance password", () => {
  const names = [
    "WAREHOUSE_DIAGNOSTICS_PASSWORD",
    "BENCHMARK_OWNER_PASSWORD",
    "BACKUP_READER_PASSWORD",
    "POSTGRES_EXPORTER_PASSWORD",
  ];
  const root = new URL("../../../../", import.meta.url);
  const python = spawnSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      "import json; from metrics_book.dev.stack import ROLE_PASSWORD_NAMES; print(json.dumps(ROLE_PASSWORD_NAMES))",
    ],
    { cwd: fileURLToPath(root), encoding: "utf8" },
  );
  expect(python.status, python.stderr).toBe(0);
  const passwords: unknown = JSON.parse(python.stdout);
  expect(passwords).toEqual(
    expect.arrayContaining([
      ...names,
      "RESTORE_OWNER_PASSWORD",
      "RESTORE_ADMIN_PASSWORD",
    ]),
  );
  const compose = parse(
    readFileSync(new URL("stack/compose.yml", root), "utf8"),
  ) as {
    services: { postgres: { environment: Record<string, unknown> } };
  };
  expect(compose).toMatchObject({
    services: {
      restore_sandbox: { environment: { RESTORE_OWNER_PASSWORD: null } },
      postgres: {
        environment: Object.fromEntries(names.map((name) => [name, null])),
      },
    },
  });
  expect(compose.services.postgres.environment).not.toHaveProperty(
    "RESTORE_OWNER_PASSWORD",
  );
});

it.each(["api_rw", "jobs_rw", "audit_writer", "backup_reader"] as const)(
  "%s cannot read statement statistics through functions or views",
  async (role) => {
    const url = role === "backup_reader" ? opsRoleUrl(role) : roleUrl(role);
    await connect(url, async (client) => {
      expect(
        (
          await client.query(
            "select has_table_privilege(current_user, 'public.pg_stat_statements', 'SELECT') as statements_view, has_table_privilege(current_user, 'public.pg_stat_statements_info', 'SELECT') as info_view, has_function_privilege(current_user, 'public.pg_stat_statements(boolean)', 'EXECUTE') as statements_function, has_function_privilege(current_user, 'public.pg_stat_statements_info()', 'EXECUTE') as info_function",
          )
        ).rows,
      ).toEqual([
        {
          statements_view: false,
          info_view: false,
          statements_function: false,
          info_function: false,
        },
      ]);
      for (const query of [
        "select * from public.pg_stat_statements(true)",
        "select * from public.pg_stat_statements_info()",
        "select * from public.pg_stat_statements",
        "select * from public.pg_stat_statements_info",
      ])
        await expect(
          client.query(query).then(() => undefined),
          query,
        ).rejects.toMatchObject({
          code: "42501",
        });
    });
  },
);

it("benchmark owner cannot connect to live databases", async () => {
  const url = opsRoleUrl("benchmark_owner");
  await connect(url, async (client) => {
    await client.query("begin");
    await client.query("create table public.benchmark_probe (amount integer)");
    await client.query("insert into public.benchmark_probe values (42)");
    expect(
      (await client.query("select * from public.benchmark_probe")).rows,
    ).toEqual([{ amount: 42 }]);
    await client.query("drop table public.benchmark_probe");
    await client.query("rollback");
  });
  for (const database of ["metrics_book", "warehouse"]) {
    await expect(
      connect(databaseUrl(url, database), (client) => client.query("select 1")),
    ).rejects.toMatchObject({ code: "42501" });
  }
});

it("diagnostics reads future tables without write or owner rights", async () => {
  const ownerUrl = databaseUrl(roleUrl("warehouse"), "warehouse");
  await connect(ownerUrl, async (owner) => {
    try {
      await owner.query("create schema diagnostics_future");
      await owner.query(
        "create table diagnostics_future.orders (amount integer)",
      );
      await owner.query("insert into diagnostics_future.orders values (42)");
      await owner.query(
        "create view diagnostics_future.order_totals as select sum(amount)::int as amount from diagnostics_future.orders",
      );
      await connect(opsRoleUrl("warehouse_diagnostics"), async (reader) => {
        for (const query of [
          "select amount from diagnostics_future.orders",
          "select amount from diagnostics_future.order_totals",
        ])
          expect((await reader.query(query)).rows).toEqual([{ amount: 42 }]);
        for (const query of [
          "insert into diagnostics_future.orders values (99)",
          "alter table diagnostics_future.orders add column forbidden integer",
          "create table diagnostics_future.forbidden (id integer)",
          "set role warehouse",
        ])
          await expect(reader.query(query)).rejects.toMatchObject({
            code: "42501",
          });
        expect(
          (
            await reader.query(
              "select nspname from pg_namespace where nspowner = current_user::regrole union all select relname from pg_class where relowner = current_user::regrole",
            )
          ).rows,
        ).toEqual([]);
      });
      await expect(
        connect(warehouseReaderUrl(), (reader) =>
          reader.query("select * from diagnostics_future.orders"),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await owner.query("drop schema if exists diagnostics_future cascade");
    }
  });
});

it("backup reader dumps noncredential app data but cannot read credentials or write", async () => {
  await connect(roleUrl("migrator"), async (owner) => {
    try {
      await owner.query("create schema backup_future");
      await owner.query(
        "create table backup_future.records (id bigserial primary key, amount integer)",
      );
      await owner.query(
        "insert into backup_future.records (amount) values (42)",
      );
      await connect(opsRoleUrl("backup_reader"), async (reader) => {
        expect(
          (await reader.query("select amount from backup_future.records")).rows,
        ).toEqual([{ amount: 42 }]);
        expect(
          (
            await reader.query(
              "select last_value from backup_future.records_id_seq",
            )
          ).rows,
        ).toEqual([{ last_value: "1" }]);
        expect(
          (
            await reader.query(
              "select relation.oid::regclass::text as relation from pg_class as relation join pg_namespace as namespace on namespace.oid = relation.relnamespace where relation.relowner = 'migrator'::regrole and relation.relkind in ('r','p','v','m','S') and (not has_schema_privilege(current_user, namespace.oid, 'USAGE') or not has_table_privilege(current_user, relation.oid, 'SELECT')) order by relation.relname",
            )
          ).rows,
        ).toEqual([
          { relation: "access_impersonation" },
          { relation: "action_send_result" },
          { relation: "action_send_row" },
          { relation: "action_send_wait" },
          { relation: "app_visit" },
          { relation: "assistant_choice" },
          { relation: "assistant_request" },
          { relation: "catalog_demo_profile_binding" },
          { relation: "catalog_model_preview" },
          { relation: "catalog_model_profile" },
          { relation: "catalog_model_profile_history" },
          { relation: "compiled_sql" },
          { relation: "device_code" },
          { relation: "jwks" },
          { relation: "kept_answer" },
          { relation: "map_tile" },
          { relation: "map_tile_set" },
          { relation: "oauth_access_token" },
          { relation: "oauth_refresh_token" },
          { relation: "page_preview" },
          { relation: "page_preview_catalog_scope" },
          { relation: "password_credential" },
          { relation: "password_link" },
          { relation: "query_execution" },
          { relation: "query_result" },
          { relation: "query_result_link" },
          { relation: "query_result_row" },
          { relation: "record_published" },
          { relation: "report_preview" },
          { relation: "secret_report" },
          { relation: "secret_report_item" },
          { relation: "session" },
          { relation: "sync_caller" },
          { relation: "verification" },
        ]);
        for (const query of [
          "select token from session",
          "select * from jwks",
          "select * from verification",
          "select * from oauth_access_token",
          "select * from oauth_refresh_token",
          "select * from device_code",
          "select * from access_impersonation",
          // What a destination answered is kept a day, never in a backup.
          "select * from action_send_result",
          // What the api read of a row for a handler: gone when the send ends.
          "select * from action_send_row",
          // What a handler keeps while its send waits: the same.
          "select * from action_send_wait",
          // Who had which app open today.
          "select * from app_visit",
          // What people let their assistants do: over with the connections.
          "select * from assistant_choice",
          // What their assistants asked for, with what they would have seen.
          "select * from assistant_request",
          "select * from query_execution",
          "select * from query_result",
          "select * from query_result_row",
          "select * from query_result_link",
          "select * from record_published",
          "select * from report_preview",
          "select * from catalog_demo_profile_binding",
          "select * from catalog_model_preview",
          "select * from catalog_model_profile",
          "select * from catalog_model_profile_history",
          // Caches of compiled SQL and warehouse answers: rebuilt by reads,
          // never backed up (backup.py leaves their rows out).
          "select * from compiled_sql",
          "select * from kept_answer",
          // Each container writes its own report again after a restore.
          "select hint from secret_report_item",
          "select key_mark from secret_report",
          // Public map tiles the map_tiles job fetches again.
          "select * from map_tile",
          "select * from map_tile_set",
          "select * from page_preview_catalog_scope",
          "select * from page_preview",
          "select * from sync_caller",
          "select password_hash from password_credential",
          "select token_digest from password_link",
          "insert into backup_future.records (amount) values (99)",
          "update run set status = 'failed'",
          "delete from catalog_node",
          "select nextval('backup_future.records_id_seq')",
          "set role migrator",
          "set role jobs_rw",
        ])
          await expect(reader.query(query)).rejects.toMatchObject({
            code: "42501",
          });
      });
      const dump = spawnSync(
        "docker",
        [
          "exec",
          "--env",
          "PGPASSWORD",
          postgresContainerId(),
          "pg_dump",
          "--host=127.0.0.1",
          "--username=backup_reader",
          "--dbname=metrics_book",
          "--no-password",
          "--format=plain",
          "--exclude-table-data=session",
          "--exclude-table-data=action_send_result",
          "--exclude-table-data=action_send_row",
          "--exclude-table-data=action_send_wait",
          "--exclude-table-data=app_visit",
          "--exclude-table-data=assistant_choice",
          "--exclude-table-data=assistant_request",
          "--exclude-table-data=jwks",
          "--exclude-table-data=verification",
          "--exclude-table-data=oauth_access_token",
          "--exclude-table-data=oauth_refresh_token",
          "--exclude-table-data=device_code",
          "--exclude-table-data=access_impersonation",
          "--exclude-table-data=query_execution",
          "--exclude-table-data=query_result",
          "--exclude-table-data=query_result_row",
          "--exclude-table-data=query_result_link",
          "--exclude-table-data=report_preview",
          "--exclude-table-data=page_preview",
          "--exclude-table-data=catalog_model_sql",
          "--exclude-table-data=catalog_dbt_test_sql",
          "--exclude-table-data=catalog_model_preview",
          "--exclude-table-data=catalog_demo_profile_binding",
          "--exclude-table-data=catalog_model_profile",
          "--exclude-table-data=catalog_model_profile_history",
          "--exclude-table-data=page_export",
          "--exclude-table-data=page_preview_catalog_scope",
          "--exclude-table-data=sync_caller",
          "--exclude-table-data=password_link",
          "--exclude-table-data=password_credential",
          "--exclude-table-data=compiled_sql",
          "--exclude-table-data=kept_answer",
          "--exclude-table-data=secret_report",
          "--exclude-table-data=secret_report_item",
          "--exclude-table-data=map_tile",
          "--exclude-table-data=map_tile_set",
        ],
        {
          encoding: "utf8",
          // Query-memory fixtures make the complete app dump larger than 1 MiB.
          maxBuffer: 512 * 1024 * 1024,
          env: {
            ...process.env,
            PGPASSWORD: new URL(opsRoleUrl("backup_reader")).password,
          },
        },
      );
      expect(dump.status, dump.stderr).toBe(0);
      expect(dump.stdout).toContain(
        "COPY backup_future.records (id, amount) FROM stdin;",
      );
      expect(dump.stdout).toContain("1\t42");
      expect(dump.stdout).toContain("COPY public.run ");
    } finally {
      await owner.query("drop schema if exists backup_future cascade");
    }
  });
});

it("stock exporter role has exactly pg_monitor membership", async () => {
  const roles: OpsRole[] = [
    "warehouse_diagnostics",
    "benchmark_owner",
    "backup_reader",
    "postgres_exporter",
  ];
  await connect(roleUrl("migrator"), async (client) => {
    expect(
      (
        await client.query(
          "select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls from pg_roles where rolname = any($1) order by rolname",
          [roles],
        )
      ).rows,
    ).toEqual(
      [...roles].sort().map((rolname) => ({
        rolname,
        rolcanlogin: true,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
      })),
    );
    expect(
      (
        await client.query(
          "select member.rolname as member, parent.rolname as parent from pg_auth_members join pg_roles as member on member.oid = pg_auth_members.member join pg_roles as parent on parent.oid = pg_auth_members.roleid where member.rolname = any($1) order by member.rolname, parent.rolname",
          [roles],
        )
      ).rows,
    ).toEqual([{ member: "postgres_exporter", parent: "pg_monitor" }]);
    expect(
      (
        await client.query(
          "select extname, pg_get_userbyid(extowner) as owner from pg_extension where extname = 'pg_stat_statements'",
        )
      ).rows,
    ).toEqual([{ extname: "pg_stat_statements", owner: "postgres" }]);
    await client.query("select 'ops_sensitive_sql_marker'");
    // pg_monitor is trusted with activity text. Only the metrics projection is
    // text-free; this credential must remain confined to the exporter process.
    await connect(opsRoleUrl("postgres_exporter"), async (client) => {
      expect(
        (await client.query("show shared_preload_libraries")).rows,
      ).toEqual([{ shared_preload_libraries: "pg_stat_statements" }]);
      expect(
        (
          await client.query(
            "select count(*) from pg_stat_activity where usename = 'migrator' and query like $1",
            ["%ops_sensitive_sql_marker%"],
          )
        ).rows,
      ).toEqual([{ count: "1" }]);
      await expect(
        client.query("insert into run (job) values ('forbidden')"),
      ).rejects.toMatchObject({ code: "42501" });
    });
    const metrics = await new Promise<string>((resolve, reject) => {
      get(postgresExporterUrl(), (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          if (response.statusCode !== 200)
            reject(new Error("exporter metrics failed"));
          else resolve(body);
        });
        response.on("error", reject);
      }).on("error", reject);
    });
    expect(metrics).toMatch(/^pg_up 1$/m);
    expect(metrics).toMatch(/^pg_exporter_last_scrape_error 0$/m);
    expect(metrics).toMatch(/^pg_stat_database_/m);
    expect(
      metrics.match(
        /ops_sensitive_sql_marker|query=|queryid=|^pg_stat_statements_/m,
      ),
    ).toBeNull();
  });
});

it("maintenance roles connect only to their designated database", async () => {
  const databases = [
    "metrics_book",
    "warehouse",
    "warehouse_benchmark",
    "restore_sandbox",
    "postgres",
    "template1",
  ];
  for (const role of [
    "warehouse_diagnostics",
    "benchmark_owner",
    "restore_owner",
    "backup_reader",
    "postgres_exporter",
  ] as const) {
    const url = opsRoleUrl(role);
    for (const database of databases) {
      const attempt = connect(databaseUrl(url, database), (client) =>
        client.query("select 1"),
      );
      if (new URL(url).pathname === `/${database}`) await attempt;
      else
        await expect(attempt, `${role} on ${database}`).rejects.toMatchObject({
          // restore_owner's server has only its own database, and the live
          // server no longer has restore_sandbox at all.
          code:
            database === "restore_sandbox" ||
            (role === "restore_owner" &&
              !["postgres", "template1"].includes(database))
              ? "3D000"
              : "42501",
        });
    }
    if (role === "restore_owner") {
      const live = new URL(url);
      live.port = new URL(roleUrl("migrator")).port;
      live.pathname = "metrics_book";
      await expect(
        connect(live.href, (client) => client.query("select 1")),
      ).rejects.toMatchObject({ code: "28P01" });
    }
  }
});

it("scratch logins create schemas and trusted extensions only in their own database", async () => {
  for (const role of ["benchmark_owner", "restore_owner"] as const) {
    await connect(opsRoleUrl(role), async (client) => {
      expect(
        (
          await client.query(
            "select pg_get_userbyid(datdba) as owner, has_database_privilege(current_user, oid, 'CREATE') as extension_create from pg_database where datname = current_database()",
          )
        ).rows,
      ).toEqual([
        {
          owner: role === "restore_owner" ? "restore_admin" : role,
          extension_create: role === "benchmark_owner",
        },
      ]);
      if (role === "restore_owner") {
        await expect(
          client.query("create schema scratch_probe"),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          client.query("create extension hstore"),
        ).rejects.toMatchObject({ code: "42501" });
        await client.query("begin");
        await client.query("create table drizzle.orders(amount integer)");
        await client.query("insert into drizzle.orders values (42)");
        expect(
          (await client.query("select amount from drizzle.orders")).rows,
        ).toEqual([{ amount: 42 }]);
        await client.query("rollback");
      } else {
        await client.query("begin");
        await client.query("create schema scratch_probe");
        await client.query(
          "create table scratch_probe.orders (amount integer)",
        );
        await client.query("insert into scratch_probe.orders values (42)");
        expect(
          (await client.query("select amount from scratch_probe.orders")).rows,
        ).toEqual([{ amount: 42 }]);
        await client.query("create extension hstore schema scratch_probe");
        expect(
          (
            await client.query(
              "select 'key=>value'::scratch_probe.hstore operator(scratch_probe.->) 'key' as value",
            )
          ).rows,
        ).toEqual([{ value: "value" }]);
        await client.query("rollback");
      }
      for (const query of [
        "create extension dblink",
        "create extension postgres_fdw",
        "create extension file_fdw",
        "set role warehouse",
        "set role migrator",
      ])
        await expect(client.query(query)).rejects.toMatchObject({
          // The sandbox server has neither live role, so the name itself fails.
          code:
            role === "restore_owner" && query.startsWith("set role")
              ? "22023"
              : "42501",
        });
      if (role === "restore_owner") {
        for (const query of [
          "set role restore_admin",
          "set role restore_sandbox_access",
          "set role postgres",
        ])
          await expect(client.query(query)).rejects.toMatchObject({
            code: "42501",
          });
        expect(
          (
            await client.query(
              "select extname, pg_get_userbyid(extowner) as owner from pg_extension where extname in ('vector', 'pg_stat_statements') order by extname",
            )
          ).rows,
        ).toEqual([
          { extname: "pg_stat_statements", owner: "postgres" },
          { extname: "vector", owner: "postgres" },
        ]);
        await client.query(
          "create extension if not exists pg_stat_statements with schema public",
        );
        await client.query(
          "create extension if not exists vector with schema public",
        );
        await expect(
          client.query("drop extension pg_stat_statements"),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          client.query("create extension pg_stat_statements"),
        ).rejects.toMatchObject({ code: "42710" });
        expect(
          (await client.query("select '[1,2,3]'::vector::text as value")).rows,
        ).toEqual([{ value: "[1,2,3]" }]);
      } else
        await expect(
          client.query("create extension pg_stat_statements"),
        ).rejects.toMatchObject({ code: "42501" });
    });
  }
});

it("sandbox roles retain the non-owner privilege boundary and are absent on live", async () => {
  await connect(roleUrl("migrator"), async (client) => {
    expect(
      (
        await client.query(
          "select rolname from pg_roles where rolname in ('restore_owner','restore_admin','restore_sandbox_access')",
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await client.query(
          "select datname from pg_database where datname='restore_sandbox'",
        )
      ).rows,
    ).toEqual([]);
  });
  await connect(opsRoleUrl("restore_owner"), async (client) => {
    expect(
      (
        await client.query(
          "select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolconnlimit from pg_roles where rolname=current_user",
        )
      ).rows,
    ).toEqual([
      {
        rolname: "restore_owner",
        rolcanlogin: true,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
        rolconnlimit: 3,
      },
    ]);
    expect(
      (
        await client.query(
          "select member.rolname as member, parent.rolname as parent from pg_auth_members join pg_roles as member on member.oid=pg_auth_members.member join pg_roles as parent on parent.oid=pg_auth_members.roleid where member.rolname='restore_owner'",
        )
      ).rows,
    ).toEqual([{ member: "restore_owner", parent: "restore_sandbox_access" }]);
    expect(
      (
        await client.query(
          "select admin_option, inherit_option, set_option from pg_auth_members where member='restore_owner'::regrole and roleid='restore_sandbox_access'::regrole",
        )
      ).rows,
    ).toEqual([
      { admin_option: false, inherit_option: true, set_option: false },
    ]);
    expect(
      (
        await client.query(
          "select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname in ('restore_admin','restore_sandbox_access') order by rolname",
        )
      ).rows,
    ).toEqual(
      ["restore_admin", "restore_sandbox_access"].map((rolname) => ({
        rolname,
        rolcanlogin: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
      })),
    );
  });
  await connect(restoreAdminUrl(), async (client) => {
    expect(
      (
        await client.query(
          "select rolsuper from pg_roles where rolname=current_user",
        )
      ).rows,
    ).toEqual([{ rolsuper: true }]);
  });
});
