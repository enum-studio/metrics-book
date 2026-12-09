import pg from "pg";
import { expect, it } from "vitest";
import { refuseStaleMigrations, roleUrl } from "../../test/database.js";

// A renumbered migration leaves the old one recorded in a reused test
// database; drizzle would apply the new file again and fail halfway.
it("refuses a test database that recorded a migration the journal no longer lists", async () => {
  const url = roleUrl("migrator");
  await expect(refuseStaleMigrations(url)).resolves.toBeUndefined();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(
      "insert into drizzle.__drizzle_migrations (hash, created_at) values ('renumbered', 1)",
    );
    await expect(refuseStaleMigrations(url)).rejects.toThrow(
      /^migrations\.stale_test_database: database \S+ recorded 1 migration\(s\) that drizzle\/meta\/_journal\.json no longer lists \(when 1\).*db:test:down/,
    );
  } finally {
    await client.query(
      "delete from drizzle.__drizzle_migrations where hash = 'renumbered'",
    );
    await client.end();
  }
});
