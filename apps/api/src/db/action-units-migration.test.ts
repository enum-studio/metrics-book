import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

// The earlier api does not compare units, so a rollback must leave it no send
// that waits with one.
it("keeps the unit of the first press, and goes down and up again", async () => {
  await withMigrationDatabase(
    "action_units_round_trip",
    "0160_action_totals",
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
      const queue = async (press: string, units: string | null) => {
        const { rows } = await owner.query<{ id: string }>(
          `select public.action_send_enqueue('refund','shop','refund','o1','{}','service_account','bot','{support}','api',null,null,
              $1,'sales','[]',$2,'orders.order_id','orders.order_id',array['sales'],now(),'{}','api_key:none',$3,null,true,$4) as id`,
          [randomUUID(), "a".repeat(64), press, units],
        );
        return rows[0]?.id;
      };
      const before = await functions();
      await run("drizzle/0161_action_units.sql");
      const after = await functions();
      const press = randomUUID();
      const euros = await queue(press, '{"currency":"EUR"}');
      const plain = await queue(randomUUID(), null);
      // The row changed, and the lost answer is asked for again.
      expect(await queue(press, '{"currency":"DKK"}')).toBe(euros);
      expect(
        (
          await owner.query(
            "select decided_units from action_send where id=$1",
            [euros],
          )
        ).rows,
      ).toEqual([{ decided_units: { currency: "EUR" } }]);

      // Units stand by the field they are of, or not at all.
      for (const units of ['["EUR"]', '"EUR"', "1", "true", "null"])
        await expect(queue(randomUUID(), units)).rejects.toMatchObject({
          code: "23514",
          constraint: "action_send_decided_units_check",
        });

      await run("drizzle/down/0161_action_units.sql");
      expect(await functions()).toEqual(before);
      const { rows } = await owner.query(
        "select id,status,reason from action_send",
      );
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({
        id: euros,
        status: "failed",
        reason: "access_changed",
      });
      expect(rows).toContainEqual({
        id: plain,
        status: "pending",
        reason: null,
      });

      await run("drizzle/0161_action_units.sql");
      expect(await functions()).toEqual(after);
      expect(after).not.toEqual(before);
    },
  );
});
