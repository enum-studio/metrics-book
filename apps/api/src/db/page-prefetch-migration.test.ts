import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

const statements = async (file: string) =>
  (await readFile(file, "utf8"))
    .split("--> statement-breakpoint")
    .map((one) => one.trim())
    .filter(Boolean);

// The log keeps every row, so a rollback leaves 'open_prefetch' rows without
// the column that named their prefetch, and zero-read rows of usage_read. The
// api applies migrations as it starts: an upgrade after that must pass.
it("goes down and up again with visits and opened prefetches in the log", async () => {
  await withMigrationDatabase(
    "page_prefetch_round_trip",
    "0132_impersonated_read_links",
    async ({ owner }) => {
      const run = async (file: string) => {
        for (const sql of await statements(file)) await owner.query(sql);
      };
      const write = (action: string, kind: string, prefetch?: string) =>
        owner.query(
          `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status${prefetch === undefined ? "" : ",prefetch_id"})
            values('person','p','browser',$1,$2,$3,'page:sales/overview','allow','ok'${prefetch === undefined ? "" : ",$4"})`,
          [
            randomUUID(),
            action,
            kind,
            ...(prefetch === undefined ? [] : [prefetch]),
          ],
        );
      const reads = async () => {
        await owner.query("select usage_rollup('0 seconds')");
        const { rows } = await owner.query<{ reads: number; people: number }>(
          "select reads::integer, people::integer from usage_day where resource_kind='page'",
        );
        return rows;
      };
      await run("drizzle/0133_page_visit_once.sql");
      await write("view", "page");
      expect(await reads()).toEqual([{ reads: 1, people: 1 }]);
      await run("drizzle/0134_page_prefetch.sql");
      const prefetch = randomUUID();
      await write("view", "page", prefetch);
      await write("open_prefetch", "page", prefetch);
      await write("record_visit", "recent_visit");
      expect(await reads()).toEqual([{ reads: 1, people: 1 }]);

      await run("drizzle/down/0134_page_prefetch.sql");
      await run("drizzle/down/0133_page_visit_once.sql");
      await run("drizzle/0133_page_visit_once.sql");
      await run("drizzle/0134_page_prefetch.sql");
      await write("record_visit", "recent_visit");
      expect(await reads()).toEqual([{ reads: 2, people: 1 }]);
      // New rows are still held to it.
      await expect(write("open_prefetch", "page")).rejects.toMatchObject({
        constraint: "audit_event_open_prefetch_check",
      });
    },
  );
});
