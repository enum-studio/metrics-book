import pg from "pg";
import { afterAll } from "vitest";
import { removeIsolatedDatabase, roleUrl } from "./database.js";

// A query's stored result outlives its request, and the hourly job that expires
// it does not run here. Left behind, one run's results held 286 MiB of the test
// server's memory and overflowed the buffer ops-roles_security_test reads a
// pg_dump through, which cut the dump short.
afterAll(async () => {
  const client = new pg.Client({ connectionString: roleUrl("migrator") });
  await client.connect();
  try {
    await client.query("truncate query_result cascade");
  } finally {
    await client.end();
    await removeIsolatedDatabase();
  }
});
