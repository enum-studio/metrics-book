import pg from "pg";
import { expect, it } from "vitest";
import * as database from "../../test/database.js";
import { syncDatabase } from "../../test/sync-database.js";

it("removes sync fixture runs across resets without deleting earlier evidence", async () => {
  const admin = new pg.Client({ connectionString: database.superuserUrl() });
  await admin.connect();
  const fixture = syncDatabase();
  try {
    const before = await admin.query("select id from run order by id");
    await fixture.start();
    try {
      await fixture.reset();
      await fixture.reset();
    } finally {
      await fixture.stop();
    }
    expect((await admin.query("select id from run order by id")).rows).toEqual(
      before.rows,
    );
  } finally {
    await admin.end();
  }
});

it("removes isolated fixture databases and their cluster role dependencies", async () => {
  const admin = new pg.Client({ connectionString: database.superuserUrl() });
  await admin.connect();
  try {
    await database.isolateDatabase("ops_budgets");
    const name = database.isolatedName("ops_budgets");
    const dependencies = () =>
      admin.query(
        `select datname, deptype from pg_shdepend
         join pg_database on dbid=pg_database.oid
         where refclassid='pg_authid'::regclass
           and refobjid='sync_result_writer'::regrole and datname=$1`,
        [name],
      );
    expect((await dependencies()).rows).toEqual([
      { datname: name, deptype: "a" },
      { datname: name, deptype: "a" },
    ]);
    await database.removeIsolatedDatabase();
    expect((await dependencies()).rows).toEqual([]);
    expect(
      (await admin.query("select 1 from pg_database where datname=$1", [name]))
        .rows,
    ).toEqual([]);
  } finally {
    await admin.end();
  }
});
