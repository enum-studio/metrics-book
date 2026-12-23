import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

// The earlier api reads lists alone. Going down may take a value away, and may give
// nobody one.
it("goes down without a number becoming a list, and up again", async () => {
  await withMigrationDatabase(
    "assigned_numbers_round_trip",
    "0157_action_release",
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
                p.proowner::regrole::text as owner,p.proacl::text as acl
              from pg_proc p where p.pronamespace='public'::regnamespace
                and p.proname in ('access_valid_attributes','access_person','action_send_take') order by 1`,
          )
        ).rows;
      const assign = (domain: string, attributes: unknown) =>
        owner.query(
          `insert into access_assignment(domain,provider,roles,attributes,created_by)
            values($1,'oidc',array['viewer'],$2,'operator')`,
          [domain, JSON.stringify(attributes)],
        );
      const assigned = async () =>
        (
          await owner.query<{ who: string; attributes: unknown }>(
            "select coalesce(domain,email) as who,attributes from access_assignment order by 1",
          )
        ).rows;
      const before = await functions();
      await assign("lists.example.com", { markets: ["DK"], none: [] });
      await expect(
        assign("early.example.com", { limit: 1000 }),
      ).rejects.toMatchObject({
        constraint: "access_assignment_attributes_check",
      });

      await run("drizzle/0158_assigned_numbers.sql");
      const after = await functions();
      expect(after).not.toEqual(before);
      await assign("numbers.example.com", { limit: 1000, regions: ["north"] });
      // One made on the server, which only the access owner may change.
      const { rows: claims } = await owner.query<{ id: string }>(
        "select access_local_claim('ida@example.com','oidc','operator','first admin') as id",
      );
      await owner.query("begin");
      await owner.query("set local role access_owner");
      await owner.query(
        `update access_assignment set attributes='{"limit":5000}' where id=$1`,
        [claims[0]?.id],
      );
      await owner.query("commit");

      // The list beside the number gave nothing, and would count again.
      await assign("mixed.example.com", { markets: 5 });
      const standing = await assigned();
      await expect(
        run("drizzle/down/0158_assigned_numbers.sql"),
      ).rejects.toMatchObject({
        constraint: "access_assignment_attributes_check",
        message: expect.stringContaining("markets") as string,
      });
      expect(await assigned()).toEqual(standing);
      expect(await functions()).toEqual(after);
      await owner.query(
        "delete from access_assignment where domain='mixed.example.com'",
      );

      await run("drizzle/down/0158_assigned_numbers.sql");
      expect(await functions()).toEqual(before);
      expect(await assigned()).toEqual([
        { who: "ida@example.com", attributes: {} },
        {
          who: "lists.example.com",
          attributes: { markets: ["DK"], none: [] },
        },
        { who: "numbers.example.com", attributes: { regions: ["north"] } },
      ]);

      await run("drizzle/0158_assigned_numbers.sql");
      expect(await functions()).toEqual(after);
    },
  );
});
