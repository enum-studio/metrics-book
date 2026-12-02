import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createCliDatabase,
  processAlive,
  createHarnessDatabase,
  removeHarnessDatabase,
  superuserUrl,
} from "./database.js";

test("CLI databases block backup access until their grants are ready", async () => {
  let name = "";
  let beforePermissions: { datallowconn: boolean } | undefined;
  const database = await createCliDatabase(async (databaseName, observer) => {
    name = databaseName;
    const { rows } = await observer.query<{ datallowconn: boolean }>(
      "select datallowconn from pg_database where datname = $1",
      [databaseName],
    );
    beforePermissions = rows[0];
  });
  const observer = new pg.Client({ connectionString: superuserUrl() });
  let observerConnected = false;
  try {
    expect(beforePermissions).toEqual({ datallowconn: false });
    await observer.connect();
    observerConnected = true;
    const { rows } = await observer.query<{
      datallowconn: boolean;
      backup_reader_connect: boolean;
    }>(
      "select datallowconn, has_database_privilege('backup_reader', oid, 'CONNECT') as backup_reader_connect from pg_database where datname = $1",
      [name],
    );
    expect(rows).toEqual([
      { datallowconn: true, backup_reader_connect: false },
    ]);
  } finally {
    if (observerConnected) await observer.end();
    await database.close();
  }
});

test("run cleanup preserves a harness whose consumer still holds its lease", async () => {
  const runId = randomUUID().replaceAll("-", "");
  const database = await createHarnessDatabase(runId, "gw0", "preview");
  try {
    await removeHarnessDatabase(runId);
    const consumer = new pg.Client({
      connectionString: database.url("jobs_rw"),
    });
    await consumer.connect();
    try {
      expect(
        (await consumer.query("select count(*)::int as count from run")).rows,
      ).toEqual([{ count: 0 }]);
    } finally {
      await consumer.end();
    }
  } finally {
    await database.close();
    await removeHarnessDatabase(runId);
  }
});

test("web cloning sweeps databases whose owning process exited", async () => {
  const dead = spawnSync(process.execPath, ["-e", ""]);
  expect(dead.status).toBe(0);
  const base = await createCliDatabase();
  const template = new URL(base.url("migrator")).pathname.slice(1);
  const orphan = await createCliDatabase(undefined, {
    worker: `web_${String(dead.pid)}`,
    template,
  });
  const name = new URL(orphan.url("migrator")).pathname.slice(1);
  const consumer = new pg.Client({ connectionString: orphan.url("api_rw") });
  const errors: Error[] = [];
  const disconnected = new Promise<void>((resolve) => {
    consumer.on("error", (error) => {
      errors.push(error);
      resolve();
    });
  });
  await consumer.connect();
  await consumer.query("select 1");
  let fresh: Awaited<ReturnType<typeof createCliDatabase>> | undefined;
  try {
    fresh = await createCliDatabase(undefined, {
      worker: `web_${String(process.pid)}`,
      template,
    });
    await disconnected;
    expect(errors[0]).toMatchObject({ code: "57P01" });
    const observer = new pg.Client({ connectionString: superuserUrl() });
    await observer.connect();
    try {
      expect(
        (
          await observer.query(
            "select datname from pg_database where datname = $1",
            [name],
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await observer.end();
    }
  } finally {
    await consumer.end();
    await fresh?.close();
    await orphan.close();
    await base.close();
  }
  expect(
    errors.every((error) =>
      error instanceof pg.DatabaseError
        ? error.code === "57P01"
        : error.message === "Connection terminated unexpectedly",
    ),
  ).toBe(true);
});

test("keeps an inaccessible live process alive for cleanup", () => {
  expect(processAlive(1)).toBe(true);
});
