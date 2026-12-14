import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

const statements = async (file: string) =>
  (await readFile(file, "utf8"))
    .split("--> statement-breakpoint")
    .map((one) => one.trim())
    .filter(Boolean);

// A rollback meets the zero-read rows the rollup wrote, and the api applies
// the migration again at its next start.
it("goes down and up again with visits counted, and keeps the counts made", async () => {
  await withMigrationDatabase(
    "page_visit_once_round_trip",
    "0132_impersonated_read_links",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const run = async (file: string) => {
        for (const sql of await statements(file)) await owner.query(sql);
      };
      const write = (action: "view" | "record_visit") =>
        owner.query(
          `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
            values('person','p','browser',$1,$2,$3,'page:sales/overview','allow','ok')`,
          [randomUUID(), action, action === "view" ? "page" : "recent_visit"],
        );
      const counted = async () => {
        await owner.query("select usage_rollup('0 seconds')");
        const { rows } = await owner.query<{ reads: number; people: number }>(
          "select reads::integer, people::integer from usage_day where resource_kind='page'",
        );
        return rows;
      };
      // Before: the definition and the data each count.
      await write("view");
      await write("view");
      expect(await counted()).toEqual([{ reads: 2, people: 1 }]);
      await run("drizzle/0133_page_visit_once.sql");
      expect(await counted()).toEqual([{ reads: 2, people: 1 }]);
      for (const action of ["view", "view", "record_visit"] as const)
        await write(action);
      expect(await counted()).toEqual([{ reads: 3, people: 1 }]);
      // A day whose only row holds no read.
      await owner.query("delete from usage_day");
      await owner.query("delete from usage_read");
      await write("view");
      expect(await counted()).toEqual([{ reads: 1, people: 1 }]);

      await run("drizzle/down/0133_page_visit_once.sql");
      await write("view");
      expect(await counted()).toEqual([{ reads: 2, people: 1 }]);
      await run("drizzle/0133_page_visit_once.sql");
      await write("view");
      await write("record_visit");
      expect(await counted()).toEqual([{ reads: 3, people: 1 }]);
    },
  );
});
