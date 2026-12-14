import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

const statements = async (file: string) =>
  (await readFile(file, "utf8"))
    .split("--> statement-breakpoint")
    .map((one) => one.trim())
    .filter(Boolean);

// Existing alerts keep their exact form, a range is accepted afterwards, and
// a rollback stops while a range exists, because the older form cannot hold it.
it("adds the range to both alert tables and goes down only once none is left", async () => {
  await withMigrationDatabase(
    "alert_condition_range_round_trip",
    "0134_compiled_sql_mac",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      await owner.query(
        'insert into "user"(id,name,email,provider) values($1,$2,$3,$4)',
        ["p", "Person", "person@example.com", "google"],
      );
      const run = async (file: string) => {
        for (const sql of await statements(file)) await owner.query(sql);
      };
      const personal = (condition: string) =>
        owner.query(
          `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity) values('p','Band','shop.orders',$1::jsonb,'day','warning')`,
          [condition],
        );
      const team = (condition: string) =>
        owner.query(
          `insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by) values('viewer','Band','shop.orders',$1::jsonb,'day','warning','t','t')`,
          [condition],
        );
      const before = ['{"above":50}', '{"below":5}'];
      for (const condition of before) {
        await personal(condition);
        await team(condition);
      }
      await expect(
        personal('{"above":50,"at_most":100}'),
      ).rejects.toMatchObject({ code: "23514" });

      await run("drizzle/0135_alert_condition_range.sql");
      for (const insert of [personal, team]) {
        await insert('{"above":50,"at_most":100}');
        await insert('{"below":50,"at_least":10}');
        for (const bad of [
          '{"above":50,"at_most":50}',
          '{"below":50,"at_least":50}',
          '{"at_most":100}',
          '{"above":50,"below":100}',
        ])
          await expect(insert(bad), bad).rejects.toMatchObject({
            code: "23514",
          });
      }
      const kept = await owner.query<{ condition: unknown }>(
        "select condition from personal_alert_rule where not (jsonb_exists(condition,'at_most') or jsonb_exists(condition,'at_least')) order by condition::text",
      );
      expect(kept.rows.map((row) => row.condition)).toEqual([
        { above: 50 },
        { below: 5 },
      ]);

      await expect(
        run("drizzle/down/0135_alert_condition_range.sql"),
      ).rejects.toThrow(/still has a range/);
      // A rule edited back to a plain threshold still has the range in its history.
      const edited = await owner.query<{ id: string }>(
        `update team_alert_rule set condition='{"above":50}' where jsonb_exists(condition,'at_most') and condition->>'above'='50' returning id`,
      );
      await owner.query(
        `insert into team_alert_change(rule_id,role,actor,action,"before","after") values($1,'viewer','t','update','{"condition":{"above":50,"at_most":100}}','{"condition":{"above":50}}')`,
        [edited.rows[0]?.id],
      );
      for (const table of ["personal_alert_rule", "team_alert_rule"])
        await owner.query(
          `delete from ${table} where jsonb_exists(condition,'at_most') or jsonb_exists(condition,'at_least')`,
        );
      await expect(
        run("drizzle/down/0135_alert_condition_range.sql"),
      ).rejects.toThrow(/history still holds a range/);
      await owner.query(`delete from team_alert_rule where id=$1`, [
        edited.rows[0]?.id,
      ]);
      await run("drizzle/down/0135_alert_condition_range.sql");
      await expect(
        personal('{"above":50,"at_most":100}'),
      ).rejects.toMatchObject({ code: "23514" });
      await run("drizzle/0135_alert_condition_range.sql");
      await personal('{"above":50,"at_most":100}');
    },
  );
});
