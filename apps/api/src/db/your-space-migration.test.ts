import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

const statements = async (file: string) =>
  (await readFile(file, "utf8"))
    .split("--> statement-breakpoint")
    .map((one) => one.trim())
    .filter(Boolean);

// docs/specs/2026-12-10-your-space.md, Y4: a person's saved items keep the
// order the Saved screen listed them in, oldest first in each folder, and
// 0122's down script takes the space's columns and block items away again.
it("orders existing saved items by when they were saved, per folder, and reverses cleanly", async () => {
  await withMigrationDatabase(
    "your_space_up",
    "0121_declared_apps",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const person = randomUUID();
      const folder = randomUUID();
      await owner.query(
        `insert into "user"(id, name, email, provider, email_verified_at_sign_in, updated_at)
         values ($1, 'P', $2, 'google', true, now())`,
        [person, `${person}@example.com`],
      );
      await owner.query(
        "insert into saved_folder(id, user_id, name) values ($1, $2, 'Monday')",
        [folder, person],
      );
      await owner.query(
        `insert into saved_item(user_id, kind, target, folder_id, created_at) values
           ($1, 'page', 'b', $2, now() - interval '1 day'),
           ($1, 'page', 'a', $2, now()),
           ($1, 'metric', 's.m', null, now() - interval '2 days'),
           ($1, 'report', 'r.html', null, now() - interval '1 day')`,
        [person, folder],
      );
      for (const sql of await statements("drizzle/0122_your_space.sql"))
        await owner.query(sql);
      const { rows } = await owner.query<{
        target: string;
        position: number;
      }>(
        "select target, position from saved_item where user_id=$1 order by folder_id nulls first, position",
        [person],
      );
      expect(rows).toEqual([
        { target: "s.m", position: 0 },
        { target: "r.html", position: 1 },
        { target: "b", position: 0 },
        { target: "a", position: 1 },
      ]);
      await owner.query(
        `insert into saved_item(user_id, kind, target, folder_id, page_path, block_place, block_key)
         values ($1, 'block', $2, $3, 'sales/overview', '0.1', $4)`,
        [person, randomUUID(), folder, "a".repeat(64)],
      );
      await expect(
        owner.query(
          `insert into saved_item(user_id, kind, target, page_path, block_place, block_key)
           values ($1, 'block', $2, '../x', '0.1', $3)`,
          [person, randomUUID(), "a".repeat(64)],
        ),
      ).rejects.toMatchObject({ constraint: "saved_item_block_check" });
      await expect(
        owner.query(
          "insert into saved_item(user_id, kind, target, filters) values ($1, 'page', 'p', '{}')",
          [person],
        ),
      ).rejects.toMatchObject({ constraint: "saved_item_block_check" });

      for (const sql of await statements("drizzle/down/0122_your_space.sql"))
        await owner.query(sql);
      expect(
        (
          await owner.query(
            "select count(*)::int as n from saved_item where user_id=$1",
            [person],
          )
        ).rows,
      ).toEqual([{ n: 4 }]);
      expect(
        (
          await owner.query(
            "select column_name from information_schema.columns where table_name='saved_item' and column_name in ('position','block_key')",
          )
        ).rows,
      ).toEqual([]);
    },
  );
});
