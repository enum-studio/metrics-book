import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it, vi } from "vitest";
import {
  composeProject,
  postgresContainerId,
  preparePostgresExporter,
  removeDatabase,
  removeWorkerDatabases,
  resetWorkerDatabase,
  roleUrl,
  startDatabase,
  superuserUrl,
  useOwnServer,
} from "../../test/database.js";

// Four cases need a server of their own: one kills processes in it, one
// restarts it, two rebuild its templates. They share one, started by the first
// and removed here, and each leaves it serving.
const OWN = "testdatabase";
afterAll(() => {
  useOwnServer(OWN);
  try {
    removeDatabase();
  } finally {
    useOwnServer(undefined);
  }
});

it("disables durability only on the disposable test server", async () => {
  const client = new pg.Client({ connectionString: roleUrl("api_rw") });
  await client.connect();
  try {
    expect(
      (
        await client.query(
          "select name, setting from pg_settings where name in ('fsync', 'synchronous_commit', 'full_page_writes') order by name",
        )
      ).rows,
    ).toEqual([
      { name: "fsync", setting: "off" },
      { name: "full_page_writes", setting: "off" },
      { name: "synchronous_commit", setting: "off" },
    ]);
  } finally {
    await client.end();
  }
});

it("keeps connections alive when an orphaned exec child exits non-zero", async () => {
  useOwnServer(OWN);
  let client: pg.Client | undefined;
  try {
    startDatabase();
    client = new pg.Client({ connectionString: roleUrl("api_rw") });
    const errors: Error[] = [];
    client.on("error", (error: Error) => errors.push(error));
    await client.connect();
    const query = "select pg_postmaster_start_time(), pg_backend_pid()";
    const before = await client.query(query);
    const container = postgresContainerId();
    const parent = spawnSync(
      "docker",
      [
        "exec",
        container,
        "sh",
        "-c",
        // Gate the failure until the parent is dead and adoption is verified.
        "sh -c 'while [ ! -f /tmp/orphan-release ]; do sleep 0.05; done; exit 2' </dev/null >/dev/null 2>&1 & echo $!; kill -KILL $$",
      ],
      { encoding: "utf8" },
    );
    expect(parent.status).toBe(137);
    const pid = parent.stdout.trim();
    expect(pid).toMatch(/^\d+$/);
    const status = execFileSync(
      "docker",
      ["exec", container, "cat", `/proc/${pid}/status`],
      { encoding: "utf8" },
    );
    expect(status).toMatch(/^PPid:\s+1$/m);
    execFileSync("docker", [
      "exec",
      container,
      "sh",
      "-c",
      'touch /tmp/orphan-release; for attempt in $(seq 1 600); do [ -e /proc/"$1" ] || exit 0; sleep 0.05; done; exit 1',
      "--",
      pid,
    ]);
    expect((await client.query(query)).rows).toEqual(before.rows);
    expect(errors).toEqual([]);
  } finally {
    try {
      await client?.end();
    } finally {
      useOwnServer(undefined);
    }
  }
}, 120_000);

// The restart is this file's own server, so the shared stack keeps serving every other file.
it("recovers monitoring after Postgres restarts without restarting the exporter", async () => {
  useOwnServer(OWN);
  try {
    startDatabase();
    const started = () =>
      execFileSync(
        "docker",
        [
          "inspect",
          "--format",
          "{{.State.StartedAt}}",
          `${composeProject()}-postgres_exporter-1`,
        ],
        { encoding: "utf8" },
      );
    await preparePostgresExporter();
    const before = started();
    execFileSync("docker", ["restart", postgresContainerId()]);
    await preparePostgresExporter();
    expect(started()).toBe(before);
  } finally {
    useOwnServer(undefined);
  }
}, 120_000);

it("preserves another run's worker database when rebuilding the same slot", async () => {
  vi.stubEnv("MB_API_PARALLEL", "1");
  const firstRun = randomUUID().replaceAll("-", "");
  const secondRun = randomUUID().replaceAll("-", "");
  vi.stubEnv("MB_API_RUN_ID", firstRun);
  await resetWorkerDatabase();
  const url = roleUrl("migrator");
  const first = new pg.Client({ connectionString: url });
  await first.connect();
  try {
    await first.query(
      "insert into run(job,trigger,git_sha,status) values('run_isolation','manual','first','running')",
    );
    vi.stubEnv("MB_API_RUN_ID", secondRun);
    expect(new URL(roleUrl("migrator")).pathname).not.toBe(
      new URL(url).pathname,
    );
    vi.stubEnv("DATABASE_URL", roleUrl("api_rw"));
    vi.stubEnv("MIGRATOR_PASSWORD", "migrator_test");
    vi.stubEnv("POSTGRES_PASSWORD", "postgres_test");
    await resetWorkerDatabase();
    expect(
      (await first.query("select git_sha from run where job='run_isolation'"))
        .rows,
    ).toEqual([{ git_sha: "first" }]);
  } finally {
    await first.end();
    try {
      await removeWorkerDatabases(firstRun);
      await removeWorkerDatabases(secondRun);
    } finally {
      vi.unstubAllEnvs();
    }
  }
});

it("does not copy serial fixture writes into workers", async () => {
  const sourceUrl = roleUrl("migrator");
  const source = new pg.Client({ connectionString: sourceUrl });
  const marker = randomUUID();
  await source.connect();
  try {
    await source.query(
      "insert into run(id,job,trigger,git_sha,status) values($1,'snapshot_isolation','manual','snapshot','failed')",
      [marker],
    );
  } finally {
    await source.end();
  }
  const runId = randomUUID().replaceAll("-", "");
  vi.stubEnv("MB_API_PARALLEL", "1");
  vi.stubEnv("MB_API_RUN_ID", runId);
  const worker = new pg.Client({ connectionString: roleUrl("migrator") });
  try {
    expect(new URL(roleUrl("migrator")).pathname).not.toBe(
      new URL(sourceUrl).pathname,
    );
    await resetWorkerDatabase();
    await worker.connect();
    expect(
      (await worker.query("select id from run where id=$1", [marker])).rows,
    ).toEqual([]);
  } finally {
    await worker.end();
    try {
      await removeWorkerDatabases(runId);
    } finally {
      vi.unstubAllEnvs();
      const cleanup = new pg.Client({ connectionString: sourceUrl });
      await cleanup.connect();
      try {
        await cleanup.query("delete from run where id=$1", [marker]);
      } finally {
        await cleanup.end();
      }
    }
  }
});

it("clones clean migrated templates while the serial database has private rows and triggers", async () => {
  const { migrateDatabase } = await import("./migrate.js");
  const { prepareDatabase, createCliDatabase } =
    await import("../../test/database.js");
  useOwnServer(OWN);
  let database: Awaited<ReturnType<typeof createCliDatabase>> | undefined;
  let client: pg.Client | undefined;
  try {
    startDatabase();
    const admin = new pg.Client({ connectionString: superuserUrl() });
    await admin.connect();
    try {
      await admin.query(
        "create database api_template_000000000000 template template0",
      );
      await prepareDatabase();
      expect(
        (await admin.query("select to_regclass('public.run') as name")).rows,
      ).toEqual([{ name: null }]);
      expect(
        (
          await admin.query(
            "select datname from pg_database where datname = 'api_template_000000000000'",
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await admin.end();
    }
    await migrateDatabase(roleUrl("migrator"));
    const serial = new pg.Client({ connectionString: roleUrl("migrator") });
    await serial.connect();
    try {
      await serial.query(
        "insert into run(job,trigger,git_sha,status) values('serial_canary','manual','serial','running')",
      );
      await serial.query(
        "create function serial_canary() returns trigger language plpgsql as $$ begin raise exception 'serial trigger reached'; end $$",
      );
      await serial.query(
        "create trigger serial_canary before insert on run for each row execute function serial_canary()",
      );
    } finally {
      await serial.end();
    }
    await prepareDatabase();
    // A standalone suite has no API worker slot or run identity.
    vi.stubEnv("MB_API_PARALLEL", "");
    database = await createCliDatabase();
    client = new pg.Client({ connectionString: database.url("jobs_rw") });
    await client.connect();
    expect((await client.query("select * from run")).rows).toEqual([]);
    await client.query(
      "insert into run(job,trigger,git_sha,status) values('harness_canary','manual','harness','running')",
    );
    expect((await client.query("select git_sha from run")).rows).toEqual([
      { git_sha: "harness" },
    ]);
  } finally {
    await client?.end();
    await database?.close();
    vi.unstubAllEnvs();
    useOwnServer(undefined);
  }
}, 120_000);

it("matches production schema, default, extension and statement privileges", async () => {
  const { migrateDatabase } = await import("./migrate.js");
  const { createHarnessDatabase, SYNC_RESULT_GRANTS } =
    await import("../../test/database.js");
  const queries = [
    // An ACL lists grants in the order they were made; compare them as a set.
    "select nspname, array(select item::text from unnest(coalesce(nspacl, acldefault('n', nspowner))) as item order by 1) as nspacl from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema' order by nspname",
    "select pg_get_userbyid(defaclrole) as role, coalesce(nspname, '') as schema, defaclobjtype, defaclacl::text from pg_default_acl left join pg_namespace on pg_namespace.oid = defaclnamespace order by role, schema, defaclobjtype",
    "select extname, extversion, pg_get_userbyid(extowner) as owner, nspname, extrelocatable from pg_extension join pg_namespace on pg_namespace.oid = extnamespace order by extname",
    "select proname, pg_get_function_identity_arguments(oid) as arguments, proacl::text from pg_proc where pronamespace = 'public'::regnamespace and proname in ('pg_stat_statements', 'pg_stat_statements_info') order by proname, arguments",
    // The view revokes protect query text: a view runs with its owner's rights.
    "select relname, relacl::text from pg_class where relnamespace = 'public'::regnamespace and relname like 'pg_stat_statements%' order by relname",
  ];
  async function catalog(url: string) {
    const connection = new pg.Client({ connectionString: url });
    await connection.connect();
    try {
      const result: Record<string, unknown>[][] = [];
      for (const query of queries)
        result.push(
          (await connection.query<Record<string, unknown>>(query)).rows,
        );
      return result;
    } finally {
      await connection.end();
    }
  }
  useOwnServer(OWN);
  let clone: Awaited<ReturnType<typeof createHarnessDatabase>> | undefined;
  try {
    startDatabase();
    await migrateDatabase(roleUrl("migrator"));
    clone = await createHarnessDatabase(
      randomUUID().replaceAll("-", ""),
      "main",
    );
    // The one designed difference: the template drops the result writer's
    // grants, which every worker database restores.
    const cloneAdmin = new URL(superuserUrl());
    cloneAdmin.pathname = new URL(clone.url("migrator")).pathname;
    const grants = new pg.Client({ connectionString: cloneAdmin.href });
    await grants.connect();
    try {
      await grants.query(SYNC_RESULT_GRANTS);
    } finally {
      await grants.end();
    }
    expect(await catalog(clone.url("migrator"))).toEqual(
      await catalog(roleUrl("migrator")),
    );
  } finally {
    try {
      await clone?.close();
    } finally {
      useOwnServer(undefined);
    }
  }
}, 120_000);
