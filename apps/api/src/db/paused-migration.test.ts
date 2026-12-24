import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

// The earlier api knows no pause, so a rollback would start what a person stopped.
it("does not go down while anything is paused, and goes down and up again after", async () => {
  await withMigrationDatabase(
    "paused_round_trip",
    "0162_app_work",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      // In one transaction, as the migrator runs a file: it sets a role for it.
      const run = async (file: string) => {
        await owner.query("begin");
        try {
          await owner.query(await readFile(file, "utf8"));
          await owner.query("commit");
        } catch (error) {
          await owner.query("rollback");
          throw error;
        }
      };
      const up = "drizzle/0163_paused.sql";
      const down = "drizzle/down/0163_paused.sql";
      const pause = () =>
        owner.query("insert into paused(name,paused_by) values('shop','x')");
      await run(up);
      await pause();
      await expect(run(down)).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("mb access resume") as string,
      });
      expect((await owner.query("select name from paused")).rows).toEqual([
        { name: "shop" },
      ]);

      await owner.query("delete from paused");
      await run(down);
      expect(
        (await owner.query("select to_regclass('public.paused') as relation"))
          .rows,
      ).toEqual([{ relation: null }]);
      await run(up);
      await pause();
    },
  );
}, 120_000);
