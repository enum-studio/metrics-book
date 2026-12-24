import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

// The earlier sender knows no release, so a rollback must leave it no send that
// waits for one, and the api must be able to queue again.
it("goes down with sends waiting and up again", async () => {
  await withMigrationDatabase(
    "action_release_round_trip",
    "0157_action_sends",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const run = async (file: string) => {
        for (const sql of (await readFile(file, "utf8")).split(
          "--> statement-breakpoint",
        ))
          await owner.query(sql);
      };
      const functions = async () =>
        (
          await owner.query<Record<string, unknown>>(
            `select p.oid::regprocedure::text as name,md5(pg_get_functiondef(p.oid)) as body,
                has_function_privilege('api_rw',p.oid,'EXECUTE') as api,
                has_function_privilege('sync_grant_consumer',p.oid,'EXECUTE') as sender
              from pg_proc p where p.pronamespace='public'::regnamespace
                and starts_with(p.proname,'action_send') order by 1`,
          )
        ).rows;
      const queue = async (requireRelease: boolean) => {
        const { rows } = await owner.query<{ id: string }>(
          `select public.action_send_enqueue('refund','shop','refund','o1','{}','service_account','bot','{support}','api',null,null,
              $1,'sales','[]',$2,'orders.order_id','orders.order_id',array['sales'],now(),'{}','api_key:none',$3,null,$4) as id`,
          [randomUUID(), "a".repeat(64), randomUUID(), requireRelease],
        );
        return rows[0]?.id;
      };
      const before = await functions();
      await run("drizzle/0158_action_release.sql");
      const after = await functions();
      expect(after).not.toEqual(before);
      const held = await queue(true);
      const free = await queue(false);

      await run("drizzle/down/0158_action_release.sql");
      expect(await functions()).toEqual(before);
      const { rows } = await owner.query<{ id: string }>(
        "select id,status,reason from action_send",
      );
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({
        id: held,
        status: "failed",
        reason: "access_changed",
      });
      expect(rows).toContainEqual({
        id: free,
        status: "pending",
        reason: null,
      });

      await run("drizzle/0158_action_release.sql");
      expect(await functions()).toEqual(after);
      expect(await queue(true)).toBeDefined();
    },
  );
});
