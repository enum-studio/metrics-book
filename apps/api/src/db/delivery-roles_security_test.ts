import { spawn, spawnSync } from "node:child_process";
import pg from "pg";
import { expect, it } from "vitest";
import {
  postgresContainerId,
  removeDatabase,
  roleUrl,
  startDatabase,
  superuserUrl,
  useOwnServer,
} from "../../test/database.js";
import { migrateDatabase } from "./migrate.js";

const ROLES = [
  "sync_grant_consumer",
  "sync_result_writer",
  "warehouse_export_reader",
];
const SYNTHETIC = "a".repeat(48);
// pg_hba.conf includes this file; only postgres and root can write its directory.
const SENDER_HBA = "/var/lib/postgresql/18/docker/metrics-book-sender-hba.conf";

function ownerAndMode(user?: string) {
  const result = spawnSync(
    "docker",
    [
      "exec",
      ...(user ? ["--user", user] : []),
      postgresContainerId(),
      "sh",
      "-c",
      'test "$PGDATA" = "${1%/*}" && stat -c "%U %a" "$PGDATA" "$1"',
      "sh",
      SENDER_HBA,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim().split("\n");
}

function operator(
  script: "activate_sender" | "05_sender_hba.sh",
  mode: string,
  user?: string,
) {
  const names = {
    MB_DELIVERY_ROLES: mode,
    SYNC_GRANT_CONSUMER_PASSWORD: SYNTHETIC,
    ...(mode === "consumer" ? {} : { SYNC_RESULT_WRITER_PASSWORD: SYNTHETIC }),
    ...(mode === "sync_postgres"
      ? { WAREHOUSE_EXPORT_READER_PASSWORD: SYNTHETIC }
      : {}),
  };
  const result = spawnSync(
    "docker",
    [
      "exec",
      ...(user ? ["--user", user] : []),
      ...Object.keys(names).flatMap((name) => ["--env", name]),
      postgresContainerId(),
      "bash",
      `/docker-entrypoint-initdb.d/${script}`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...names },
      timeout: 15_000,
    },
  );
  expect(result.stdout + result.stderr).not.toContain(SYNTHETIC);
  return result;
}

async function activationIsHiddenFromMonitoring(admin: pg.Client) {
  const observer = new pg.Client({ connectionString: superuserUrl() });
  await observer.connect();
  await observer.query("set role pg_monitor");
  await admin.query("begin");
  await admin.query(
    "select pg_advisory_xact_lock(hashtextextended('metrics_book.provision.sync_roles',0))",
  );
  const application = "delivery_activation_activity_proof";
  const child = spawn(
    "docker",
    [
      "exec",
      "--env",
      "MB_DELIVERY_ROLES",
      "--env",
      "SYNC_GRANT_CONSUMER_PASSWORD",
      "--env",
      "PGAPPNAME",
      postgresContainerId(),
      "bash",
      "/docker-entrypoint-initdb.d/activate_sender",
    ],
    {
      env: {
        ...process.env,
        MB_DELIVERY_ROLES: "consumer",
        SYNC_GRANT_CONSUMER_PASSWORD: SYNTHETIC,
        PGAPPNAME: application,
      },
      stdio: "ignore",
    },
  );
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  const timeout = setTimeout(() => child.kill("SIGTERM"), 15_000);
  try {
    const deadline = Date.now() + 10_000;
    let observed = false;
    while (Date.now() < deadline) {
      const state = await observer.query<{
        hidden: boolean;
        no_password: boolean;
      }>(
        "select activity.state='disabled' as hidden, position($2 in activity.query)=0 as no_password from pg_stat_activity activity where application_name=$1 and exists (select from pg_locks where pid=activity.pid and locktype='advisory' and not granted)",
        [application, SYNTHETIC],
      );
      if (state.rowCount === 1) {
        expect(state.rows).toEqual([{ hidden: true, no_password: true }]);
        observed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(observed).toBe(true);
  } finally {
    await admin.query("rollback");
    try {
      expect(await exited).toBe(0);
    } finally {
      clearTimeout(timeout);
      await observer.end();
    }
  }
}

it("activates only opted-in delivery roles and health replay preserves an operator NOLOGIN stop", async () => {
  useOwnServer("deliveryroles");
  try {
    startDatabase();
    await migrateDatabase(roleUrl("migrator"));
    const admin = new pg.Client({ connectionString: superuserUrl() });
    await admin.connect();
    try {
      const logins = async () =>
        (
          await admin.query<{ rolname: string }>(
            "select rolname from pg_roles where rolname=any($1) and rolcanlogin order by rolname",
            [ROLES],
          )
        ).rows.map((row) => row.rolname);
      for (const [mode, wanted, rules] of [
        [
          "consumer",
          ROLES.slice(0, 1),
          "host metrics_book sync_grant_consumer all scram-sha-256\n",
        ],
        [
          "sync",
          ROLES.slice(0, 2),
          "host metrics_book sync_grant_consumer,sync_result_writer all scram-sha-256\n",
        ],
        [
          "sync_postgres",
          ROLES,
          "host metrics_book sync_grant_consumer,sync_result_writer all scram-sha-256\nhost warehouse warehouse_export_reader all scram-sha-256\n",
        ],
      ] satisfies [string, string[], string][]) {
        await admin.query(
          "alter role sync_grant_consumer nologin password null; alter role sync_result_writer nologin password null; alter role warehouse_export_reader nologin password null",
        );
        const configured = operator("05_sender_hba.sh", mode);
        expect(configured.status, configured.stderr).toBe(0);
        expect(await logins()).toEqual([]);
        const content = await admin.query<{ content: string }>(
          "select pg_read_file($1) as content",
          [SENDER_HBA],
        );
        expect(content.rows[0]?.content).toBe(
          "# Isolated delivery roles; generated from the operator opt-in.\n" +
            rules,
        );
        const activated = operator("activate_sender", mode);
        expect(activated.status, activated.stderr).toBe(0);
        expect(await logins()).toEqual(wanted);
        await admin.query("alter role sync_grant_consumer nologin");
        await admin.query(
          "create temp table delivery_roles_before as select * from pg_authid where rolname=any($1)",
          [ROLES],
        );
        const replay = operator("05_sender_hba.sh", mode);
        expect(replay.status, replay.stderr).toBe(0);
        expect(
          (
            await admin.query(
              "select not exists ((select * from pg_authid where rolname=any($1)) except (select * from delivery_roles_before)) as unchanged",
              [ROLES],
            )
          ).rows,
        ).toEqual([{ unchanged: true }]);
        await admin.query("drop table delivery_roles_before");
      }
      // The healthcheck runs as root and first-start init as postgres: each
      // replaces the other's file, which stays postgres's own and unshared.
      expect(ownerAndMode()).toEqual(["postgres 700", "postgres 600"]);
      const asPostgres = operator("05_sender_hba.sh", "consumer", "postgres");
      expect(asPostgres.status, asPostgres.stderr).toBe(0);
      expect(ownerAndMode("postgres")).toEqual([
        "postgres 700",
        "postgres 600",
      ]);
      const asRoot = operator("05_sender_hba.sh", "sync", "root");
      expect(asRoot.status, asRoot.stderr).toBe(0);
      expect(ownerAndMode()).toEqual(["postgres 700", "postgres 600"]);
      await activationIsHiddenFromMonitoring(admin);
      await admin.query(
        "alter role sync_grant_consumer nologin; alter role sync_result_writer nologin superuser; alter role warehouse_export_reader nologin",
      );
      try {
        const refused = operator("activate_sender", "consumer");
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).toContain("Incompatible delivery role");
        expect(await logins()).toEqual([]);
      } finally {
        await admin.query("alter role sync_result_writer nosuperuser");
      }
      const disabled = operator("05_sender_hba.sh", "");
      expect(disabled.status, disabled.stderr).toBe(0);
      expect(
        (
          await admin.query<{ content: string }>(
            "select pg_read_file($1) as content",
            [SENDER_HBA],
          )
        ).rows[0]?.content,
      ).not.toContain("host ");
      expect(operator("activate_sender", "").status).not.toBe(0);
    } finally {
      await admin.end();
    }
  } finally {
    try {
      removeDatabase();
    } finally {
      useOwnServer(undefined);
    }
  }
}, 240_000);
