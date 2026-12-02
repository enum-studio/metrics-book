import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import {
  roleUrl,
  cerbosUrl,
  composeProject,
  createCliDatabase,
  useOwnServer,
} from "./database.js";
import { warmAnfraFixture } from "./anfra-fixture.js";
import { syncDatabase } from "./sync-database.js";

test("workers use distinct databases and cannot see each other's writes", async () => {
  const directory = process.env.MB_ISOLATION_REPORTS;
  const worker = process.env.VITEST_POOL_ID;
  const runId = process.env.MB_API_RUN_ID;
  if (!directory || !worker || !runId)
    throw new Error("Isolation runner is missing");
  const client = new pg.Client({ connectionString: roleUrl("migrator") });
  await client.connect();
  const anfra = await warmAnfraFixture();
  const cliDatabases: Awaited<ReturnType<typeof createCliDatabase>>[] = [];
  const cliClients: pg.Client[] = [];
  const sync = syncDatabase();
  try {
    await sync.start();
    for (const slot of ["a", "b"]) {
      const database = await createCliDatabase();
      cliDatabases.push(database);
      const connection = new pg.Client({
        connectionString: database.url("migrator"),
      });
      await connection.connect();
      cliClients.push(connection);
      expect((await connection.query("select * from run")).rows).toEqual([]);
      await connection.query(
        "insert into run(job,trigger,git_sha,status) values('cli_isolation','manual',$1,'running')",
        [`${worker}_${slot}`],
      );
    }
    await client.query(
      "insert into run (job, trigger, git_sha, status) values ('worker_isolation', 'manual', $1, 'running')",
      [worker],
    );
    const { rows } = await client.query<{ database: string }>(
      "select current_database() as database",
    );
    // A file's own server is named and placed with its worker.
    useOwnServer("isolation");
    const own = `${composeProject()}:${new URL(roleUrl("migrator")).port}`;
    useOwnServer(undefined);
    writeFileSync(
      join(directory, worker),
      JSON.stringify({
        database: rows[0]?.database,
        cli: cliDatabases.map(
          (database) => new URL(database.url("migrator")).pathname,
        ),
        cerbos: cerbosUrl().port,
        anfra: anfra.url.port,
        own,
      }),
    );
    await vi.waitFor(
      () => {
        expect(readdirSync(directory)).toHaveLength(2);
      },
      {
        timeout: 30_000,
      },
    );
    const databases = readdirSync(directory).map((file) =>
      z
        .object({
          database: z.string(),
          cli: z.array(z.string()),
          cerbos: z.string(),
          anfra: z.string(),
          own: z.string(),
        })
        .parse(JSON.parse(readFileSync(join(directory, file), "utf8"))),
    );
    const cliNames = databases.flatMap((row) => row.cli);
    expect(new Set(cliNames).size).toBe(4);
    for (const name of cliNames)
      expect(name).toMatch(
        new RegExp(`^/api_${runId}_worker_[1-9][0-9]*_cli_[1-9][0-9]*$`),
      );
    for (const [index, connection] of cliClients.entries())
      expect(
        (
          await connection.query(
            "select git_sha from run where job='cli_isolation'",
          )
        ).rows,
      ).toEqual([{ git_sha: `${worker}_${index === 0 ? "a" : "b"}` }]);
    expect(new Set(databases.map((row) => row.database)).size).toBe(2);
    expect(new Set(databases.map((row) => row.cerbos)).size).toBe(2);
    expect(new Set(databases.map((row) => row.anfra)).size).toBe(2);
    expect(new Set(databases.map((row) => row.own)).size).toBe(2);
    for (const pool of [sync.consumer, sync.writer])
      expect(
        (await pool.query("select current_database() as database")).rows,
      ).toEqual(rows);
    expect(
      (
        await client.query(
          "select git_sha from run where job = 'worker_isolation'",
        )
      ).rows,
    ).toEqual([{ git_sha: worker }]);
    expect((await fetch(new URL("/_cerbos/health", cerbosUrl()))).ok).toBe(
      true,
    );
  } finally {
    try {
      await Promise.all(cliClients.map((connection) => connection.end()));
      await Promise.all(cliDatabases.map((database) => database.close()));
      await sync.stop();
    } finally {
      anfra.close();
      await client.query(
        "delete from run where job = 'worker_isolation' and git_sha = $1",
        [worker],
      );
      await client.end();
    }
  }
});
