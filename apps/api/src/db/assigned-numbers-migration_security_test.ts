import { readFile } from "node:fs/promises";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import { withMigrationDatabase } from "../../test/migration-database.js";

/** Runs a migration file as its statements stand, each part in one transaction. */
const runOn = (owner: pg.Client) => async (file: string) => {
  for (const sql of (await readFile(file, "utf8")).split(
    "--> statement-breakpoint",
  ))
    await owner.query(sql);
};
const UP = "drizzle/0161_assigned_numbers.sql";
const DOWN = "drizzle/down/0161_assigned_numbers.sql";

// The earlier api reads lists alone. Going down may take a value away, and may give
// nobody one.
it("goes down without a number becoming a list, and up again", async () => {
  await withMigrationDatabase(
    "assigned_numbers_round_trip",
    "0160_action_release",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const run = runOn(owner);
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

      await run(UP);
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
      await expect(run(DOWN)).rejects.toMatchObject({
        constraint: "access_assignment_attributes_check",
        message: expect.stringContaining("markets") as string,
      });
      expect(await assigned()).toEqual(standing);
      expect(await functions()).toEqual(after);
      await owner.query(
        "delete from access_assignment where domain='mixed.example.com'",
      );

      const notices: string[] = [];
      owner.on("notice", ({ message }) => {
        notices.push(message ?? "");
      });
      await run(DOWN);
      expect(notices.sort()).toEqual(
        (
          await owner.query<{ said: string }>(
            `select format('Assignment %s loses the number of %I',id,'limit') as said
              from access_assignment where domain='numbers.example.com' or email='ida@example.com'`,
          )
        ).rows
          .map(({ said }) => said)
          .sort(),
      );
      expect(await functions()).toEqual(before);
      expect(await assigned()).toEqual([
        { who: "ida@example.com", attributes: {} },
        {
          who: "lists.example.com",
          attributes: { markets: ["DK"], none: [] },
        },
        { who: "numbers.example.com", attributes: { regions: ["north"] } },
      ]);

      await run(UP);
      expect(await functions()).toEqual(after);
    },
  );
});

it("goes down with the number of a change that was under way", async () => {
  const name = "assigned_numbers_under_way";
  await withMigrationDatabase(
    name,
    "0160_action_release",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const run = runOn(owner);
      await run(UP);
      const url = new URL(roleUrl("migrator"));
      url.pathname = name;
      const admin = new pg.Client({ connectionString: url.href });
      await admin.connect();
      try {
        await admin.query("begin");
        await admin.query(
          `insert into access_assignment(domain,provider,roles,attributes,created_by)
            values('late.example.com','oidc',array['viewer'],'{"limit":1000}','operator')`,
        );
        const { rows } = await owner.query<{ pid: number }>(
          "select pg_backend_pid() as pid",
        );
        const down = run(DOWN);
        await vi.waitFor(
          async () => {
            const waits = await admin.query<{ waits: boolean }>(
              "select cardinality(pg_blocking_pids($1))>0 as waits",
              [rows[0]?.pid],
            );
            expect(waits.rows[0]?.waits).toBe(true);
          },
          { timeout: 10_000 },
        );
        await admin.query("commit");
        await down;
        expect(
          (await owner.query("select attributes from access_assignment")).rows,
        ).toEqual([{ attributes: {} }]);
      } finally {
        await admin.end();
      }
    },
  );
});

it("names an assignment that cannot be changed, and changes nothing", async () => {
  await withMigrationDatabase(
    "assigned_numbers_stale_address",
    "0160_action_release",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const run = runOn(owner);
      await run(UP);
      await owner.query(
        `insert into "user"(id,name,email,provider,email_verified_at_sign_in)
          values('ida','Ida','ida@example.com','oidc',true)`,
      );
      const { rows } = await owner.query<{ id: string }>(
        `insert into access_assignment(email,provider,roles,attributes,created_by,state,accepted_user_id,accepted_at)
          values('ida@example.com','oidc',array['viewer'],'{"limit":1000}','operator','active','ida',now()) returning id`,
      );
      await owner.query(
        `update "user" set email='ida.new@example.com' where id='ida'`,
      );
      await expect(run(DOWN)).rejects.toMatchObject({
        constraint: "access_assignment_person_check",
        message: expect.stringContaining(rows[0]?.id ?? "missing") as string,
      });
      expect(
        (await owner.query("select attributes from access_assignment")).rows,
      ).toEqual([{ attributes: { limit: 1000 } }]);
      await owner.query(
        "update access_assignment set state='revoked',revoked_at=now()",
      );
      await run(DOWN);
      expect(
        (await owner.query("select attributes from access_assignment")).rows,
      ).toEqual([{ attributes: {} }]);
    },
  );
});
