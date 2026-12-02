import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

const TAG = "0043_records";
const TABLES =
  "select table_name from information_schema.tables where table_schema='public' and table_name in ('record_type','record','record_version') order by table_name";

it("applies 0043 on a fresh database, refuses its down script while a record exists, and reverses it otherwise", async () => {
  const down = await readFile("drizzle/down/0043_records.sql", "utf8");
  await withMigrationDatabase(
    `records_down_${String(process.pid)}`,
    TAG,
    async ({ owner, migrateUp }) => {
      await migrateUp();
      expect((await owner.query(TABLES)).rows).toHaveLength(3);

      await owner.query("begin");
      await owner.query(
        `insert into record_type(name,entity,key,fields,edit,deployed_at)
          values ('kept','partners.partner','partners.partner_id','[]','own',now())`,
      );
      await owner.query(
        "insert into record(type,entity_key,created_by,created_by_kind) values ('kept','p1','owner','person')",
      );
      const refused: unknown = await owner.query(down).then(
        () => null,
        (error: unknown) => error,
      );
      await owner.query("rollback");
      expect(refused).toMatchObject({ code: "55000" });

      await owner.query("begin");
      await owner.query(down);
      await owner.query("commit");
      expect((await owner.query(TABLES)).rows).toEqual([]);
      expect(
        (
          await owner.query(
            "select proname from pg_proc where pronamespace='public'::regnamespace and proname like 'record\\_%'",
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await owner.query(
            "select tgname from pg_trigger where tgrelid='public.audit_event'::regclass and tgname='record_reserved_audit'",
          )
        ).rows,
      ).toEqual([]);

      await migrateUp();
      expect((await owner.query(TABLES)).rows).toHaveLength(3);
    },
  );
});
