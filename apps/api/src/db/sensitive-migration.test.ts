import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

// The earlier version tells nobody who gains a sensitive permission and lets an
// administrator give one to themselves, so a rollback may not drop that unseen.
it("does not go down while a role gives a sensitive permission, and goes down and up again after", async () => {
  await withMigrationDatabase(
    "sensitive_round_trip",
    "0165_utc_zone",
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
      const up = "drizzle/0166_sensitive_permissions.sql";
      const down = "drizzle/down/0166_sensitive_permissions.sql";
      const declare = () =>
        owner.query(
          "insert into sensitive_role values('shop','see_cost','lead',true,'Shop','See costs','o@example.com')",
        );
      await run(up);
      await declare();
      await expect(run(down)).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("marked sensitive") as string,
      });
      expect(
        (await owner.query("select role from sensitive_role")).rows,
      ).toEqual([{ role: "lead" }]);

      await owner.query("delete from sensitive_role");
      await run(down);
      expect(
        (
          await owner.query(
            `select to_regclass('public.sensitive_role') as relation,
              has_function_privilege('api_rw','public.access_apply(text,text,text,text,uuid,jsonb)','EXECUTE') as applies`,
          )
        ).rows,
      ).toEqual([{ relation: null, applies: true }]);
      await run(up);
      await declare();
    },
  );
}, 120_000);
