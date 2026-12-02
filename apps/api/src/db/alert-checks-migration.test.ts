import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";
it("reverses the alert migration only when notifications, follow-ups and pending work are empty", async () => {
  const down = await readFile("drizzle/down/0046_alert_checks.sql", "utf8");
  await withMigrationDatabase(
    `alerts_down_${String(process.pid)}`,
    "0046_alert_checks",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const tables =
        "select table_name from information_schema.tables where table_schema='public' and table_name in ('alert_check','alert_follow_up','notification')";
      expect((await owner.query(tables)).rowCount).toBe(3);
      const run = await owner.query<{ id: string }>(
        "insert into run(job,trigger,git_sha,status) values('chain','manual','test','passed') returning id",
      );
      await owner.query(
        "insert into alert_check(run_id,datasets) values($1,'{}')",
        [run.rows[0]?.id],
      );
      await owner.query("begin");
      const refused: unknown = await owner.query(down).then(
        () => null,
        (error: unknown) => error,
      );
      await owner.query("rollback");
      expect(refused).toMatchObject({ code: "55000" });
      await owner.query("delete from alert_check");
      const actor = randomUUID();
      const request = randomUUID();
      await owner.query(
        'insert into "user"(id,name,email,provider) values($1,$2,$3,$4)',
        [actor, "Preview admin", `preview-${actor}@example.com`, "dev"],
      );
      await owner.query(
        "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,preview_actor_id) values('person',$1,'alert_test',$2,'query','dataset','sales','allow',$1)",
        [actor, request],
      );
      await owner.query("begin");
      const evidenceRefusal: unknown = await owner.query(down).then(
        () => null,
        (error: unknown) => error,
      );
      await owner.query("rollback");
      expect(evidenceRefusal).toMatchObject({ code: "55000" });
      expect(
        (
          await owner.query(
            "select preview_actor_id from audit_event where request_id=$1",
            [request],
          )
        ).rows,
      ).toEqual([{ preview_actor_id: actor }]);
      await owner.query("delete from audit_event where request_id=$1", [
        request,
      ]);
      await owner.query('delete from "user" where id=$1', [actor]);
      await owner.query("begin");
      await owner.query(down);
      await owner.query("commit");
      expect((await owner.query(tables)).rows).toEqual([]);
      const previewColumn =
        "select column_name from information_schema.columns where table_name='audit_event' and column_name='preview_actor_id'";
      expect((await owner.query(previewColumn)).rows).toEqual([]);
      await migrateUp();
      expect((await owner.query(previewColumn)).rows).toEqual([
        { column_name: "preview_actor_id" },
      ]);
      expect((await owner.query(tables)).rowCount).toBe(3);
    },
  );
});
