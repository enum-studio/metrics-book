import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

const statements = async (file: string) =>
  (await readFile(file, "utf8"))
    .split("--> statement-breakpoint")
    .map((one) => one.trim())
    .filter(Boolean);

// 0122 wrote the page-path length with BETWEEN inside a longer AND. Postgres
// prints that with one more pair of parentheses after a dump than in the
// database the migrations built, so restore's schema comparison refused every
// real restore. 0125 writes the two comparisons out. This proves the meaning
// is unchanged on both sides of it, and that a constraint's printed form reads
// back as itself, which is what a dump and a restore do.
it("keeps what saved_item_block_check accepts, and prints it as a fixed point", async () => {
  await withMigrationDatabase(
    "saved_item_block_check_form",
    "0124_mcp_result_publication",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const person = randomUUID();
      await owner.query(
        `insert into "user"(id, name, email, provider, email_verified_at_sign_in, updated_at)
         values ($1, 'P', $2, 'google', true, now())`,
        [person, `${person}@example.com`],
      );
      const key = "a".repeat(64);
      // Each case is a block item's page path; null stands for a page item.
      const accepted = ["a", "sales/overview", "x".repeat(512), "a.b/c"];
      const refused = [
        "",
        "x".repeat(513),
        "../x",
        "a/./b",
        "a/../b",
        "a\nb",
        "a\\b",
      ];
      const verdicts = async () => {
        const result: Record<string, boolean> = {};
        for (const path of [...accepted, ...refused]) {
          await owner.query("savepoint v");
          try {
            await owner.query(
              `insert into saved_item(user_id, kind, target, page_path, block_place, block_key)
               values ($1, 'block', $2, $3, '0.1', $4)`,
              [person, randomUUID(), path, key],
            );
            result[path] = true;
          } catch (error) {
            expect(error).toMatchObject({
              constraint: "saved_item_block_check",
            });
            result[path] = false;
          }
          await owner.query("rollback to savepoint v");
        }
        for (const [name, sql] of [
          [
            "filters on a page",
            `insert into saved_item(user_id, kind, target, filters) values ($1, 'page', 'p', '{}')`,
          ],
          [
            "block without a key",
            `insert into saved_item(user_id, kind, target, page_path, block_place) values ($1, 'block', '${randomUUID()}', 'a', '0.1')`,
          ],
        ] as const) {
          await owner.query("savepoint v");
          try {
            await owner.query(sql, [person]);
            result[name] = true;
          } catch (error) {
            expect(error).toMatchObject({
              constraint: "saved_item_block_check",
            });
            result[name] = false;
          }
          await owner.query("rollback to savepoint v");
        }
        return result;
      };
      const definition = async (): Promise<string> => {
        const { rows } = await owner.query<{ def: string }>(
          `select pg_get_constraintdef(oid) as def from pg_constraint
           where conrelid = 'saved_item'::regclass and conname = 'saved_item_block_check'`,
        );
        const def = rows[0]?.def;
        if (def === undefined)
          throw new Error("saved_item_block_check is gone");
        return def;
      };

      await owner.query("begin");
      const before = await verdicts();
      expect(Object.values(before).filter(Boolean)).toHaveLength(
        accepted.length,
      );
      const was = await definition();
      await owner.query("rollback");

      for (const sql of await statements(
        "drizzle/0125_saved_item_block_check_form.sql",
      ))
        await owner.query(sql);
      await owner.query("begin");
      expect(await verdicts()).toEqual(before);
      await owner.query("rollback");

      // A dump prints the constraint, a restore reads that text back. A
      // constraint the migrations built must print the same after it.
      const printed = await definition();
      expect(printed).not.toBe(was);
      expect(printed).not.toMatch(/between/i);
      await owner.query("create temp table block_check_copy (like saved_item)");
      await owner.query(
        `alter table block_check_copy add constraint saved_item_block_check ${printed}`,
      );
      expect(
        (
          await owner.query<{ def: string }>(
            `select pg_get_constraintdef(oid) as def from pg_constraint
             where conrelid = 'block_check_copy'::regclass and conname = 'saved_item_block_check'`,
          )
        ).rows[0]?.def,
      ).toBe(printed);

      for (const sql of await statements(
        "drizzle/down/0125_saved_item_block_check_form.sql",
      ))
        await owner.query(sql);
      expect(await definition()).toBe(was);
      await owner.query("begin");
      expect(await verdicts()).toEqual(before);
      await owner.query("rollback");
    },
  );
});
