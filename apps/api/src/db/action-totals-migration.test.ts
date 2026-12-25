import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

const UP = "drizzle/0162_action_totals.sql";
const DOWN = "drizzle/down/0162_action_totals.sql";

// The earlier api knows no total, so a rollback must leave it no send that was let
// through under one, and every other send as it was.
it("goes down with a counted send waiting and up again", async () => {
  await withMigrationDatabase(
    "action_totals_round_trip",
    "0161_assigned_numbers",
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
            `select p.oid::regprocedure::text as name,md5(pg_get_functiondef(p.oid)) as body,p.proacl::text as acl
              from pg_proc p where p.pronamespace='public'::regnamespace
                and starts_with(p.proname,'action_') order by 1`,
          )
        ).rows;
      const press = randomUUID();
      const queue = async (id: string) =>
        (
          await owner.query<{ id: string }>(
            `select public.action_send_enqueue('refund','shop','refund','o1','{}','service_account','bot','{support}','api',null,null,
              $1,'sales','[]',$2,'orders.order_id','orders.order_id',array['sales'],now(),'{}','api_key:none',$3,null,true) as id`,
            [randomUUID(), "a".repeat(64), id],
          )
        ).rows[0]?.id;
      const before = await functions();
      await run(UP);
      const after = await functions();
      expect(after.length).toBe(before.length + 6);
      const counted = await queue(press);
      const free = await queue(randomUUID());
      const { rows: held } = await owner.query<{ id: string; used: string }>(
        "select id,used::text from public.action_total_reserve('refund','service_account','bot',$1,$2)",
        [
          press,
          JSON.stringify([
            {
              name: "refunded",
              unit: "EUR",
              only_person: false,
              seconds: 3600,
              amounts: ["12.5"],
            },
          ]),
        ],
      );
      expect(held).toEqual([
        { id: expect.any(String) as string, used: "12.5" },
      ]);
      // Only the send of that very press can take it.
      await expect(
        owner.query("select public.action_total_settle(array[$1::uuid],$2)", [
          held[0]?.id,
          free,
        ]),
      ).rejects.toMatchObject({ constraint: "action_total_settle_check" });
      await owner.query(
        "select public.action_total_settle(array[$1::uuid],$2)",
        [held[0]?.id, counted],
      );

      await run(DOWN);
      expect(await functions()).toEqual(before);
      const { rows } = await owner.query<{ id: string }>(
        "select id,status,reason from action_send",
      );
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({
        id: counted,
        status: "failed",
        reason: "access_changed",
      });
      expect(rows).toContainEqual({
        id: free,
        status: "pending",
        reason: null,
      });

      await run(UP);
      expect(await functions()).toEqual(after);
    },
  );
});
