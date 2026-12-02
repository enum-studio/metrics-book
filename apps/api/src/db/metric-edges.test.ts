import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { z } from "zod";
import { expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { migrateDatabase } from "./migrate.js";

it("upgrades catalog rows from 0017 and permits several edge kinds per pair", async () => {
  const url = new URL(roleUrl("migrator"));
  const adminUrl = new URL(url);
  adminUrl.username = "postgres";
  adminUrl.password = process.env.POSTGRES_PASSWORD ?? "postgres_test";
  const admin = new pg.Client({ connectionString: adminUrl.href });
  await admin.connect();
  const folder = mkdtempSync(join(tmpdir(), "mb-metric-edges-"));
  url.pathname = "/metric_edges_migration";
  const client = new pg.Client({ connectionString: url.href });
  try {
    await admin.query(
      "create database metric_edges_migration owner migrator allow_connections false",
    );
    // A backup beside this test refuses if backup_reader can connect here,
    // as production must; open the database only after its grants are set.
    await admin.query(
      "revoke all on database metric_edges_migration from public",
    );
    await admin.query(
      "alter database metric_edges_migration allow_connections true",
    );
    adminUrl.pathname = url.pathname;
    const extension = new pg.Client({ connectionString: adminUrl.href });
    await extension.connect();
    try {
      await extension.query("create extension vector");
    } finally {
      await extension.end();
    }
    cpSync(new URL("../../drizzle", import.meta.url), folder, {
      recursive: true,
    });
    const journal = z
      .object({ entries: z.array(z.unknown()) })
      .loose()
      .parse(
        JSON.parse(readFileSync(join(folder, "meta/_journal.json"), "utf8")),
      );
    journal.entries = journal.entries.slice(0, 18);
    writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify(journal));
    await client.connect();
    await migrate(drizzle({ client }), { migrationsFolder: folder });
    await client.query(
      "insert into catalog_node (id, kind, layer, name) values ('metric:a', 'metric', 'semantic', 'a'), ('metric:b', 'metric', 'semantic', 'b')",
    );
    await client.query(
      "insert into catalog_edge values ('metric:a', 'metric:b', 'column', 'uses')",
    );
    await expect(
      client.query(
        "insert into catalog_edge values ('metric:a', 'metric:b', 'column', 'related')",
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await migrateDatabase(url.href);
    await client.query(
      "insert into catalog_edge values ('metric:a', 'metric:b', 'column', 'built_from'), ('metric:a', 'metric:b', 'column', 'mentions')",
    );
    expect(
      (
        await client.query(
          "select edge_type from catalog_edge order by edge_type",
        )
      ).rows,
    ).toEqual([
      { edge_type: "built_from" },
      { edge_type: "mentions" },
      { edge_type: "uses" },
    ]);
    await expect(
      client.query(
        "insert into catalog_edge values ('metric:a', 'metric:b', 'column', 'built_from')",
      ),
    ).rejects.toMatchObject({
      code: "23505",
      constraint: "catalog_edge_child_id_parent_id_edge_type_pk",
    });
    await expect(
      client.query(
        "insert into catalog_edge values ('metric:a', 'metric:b', 'column', 'likes')",
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "catalog_edge_edge_type_check",
    });
    await expect(
      client.query(
        "insert into catalog_node (id, kind, layer, name) values ('metric:other.a', 'metric', 'semantic', 'a')",
      ),
    ).rejects.toMatchObject({
      code: "23505",
      constraint: "catalog_node_metric_name_uidx",
    });
    expect(
      (await client.query("select count(*)::int as n from catalog_node")).rows,
    ).toEqual([{ n: 2 }]);
  } finally {
    await client.end();
    await admin.query(
      "drop database if exists metric_edges_migration with (force)",
    );
    await admin.end();
    rmSync(folder, { recursive: true });
  }
});
