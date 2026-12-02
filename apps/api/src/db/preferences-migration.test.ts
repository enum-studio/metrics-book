import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

it("re-applies 0021 after its down script removes the column and ledger entry", async () => {
  // Later migrations keep Drizzle's ledger above 0021 even after its down script.
  await withMigrationDatabase(
    "preferences_down",
    "0021_user_theme",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      await owner.query(
        await readFile("drizzle/down/0021_user_theme.sql", "utf8"),
      );
      expect(
        (
          await owner.query(
            "select column_name from information_schema.columns where table_name = 'user' and column_name = 'theme'",
          )
        ).rows,
      ).toEqual([]);
      await migrateUp();
      expect(
        (
          await owner.query(
            "select column_default from information_schema.columns where table_name = 'user' and column_name = 'theme'",
          )
        ).rows,
      ).toEqual([{ column_default: "'system'::text" }]);
    },
  );
});
