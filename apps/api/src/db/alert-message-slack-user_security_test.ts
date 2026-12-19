import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { withMigrationDatabase } from "../../test/migration-database.js";

const UP = "drizzle/0146_alert_message_slack_user.sql";
const DOWN = "drizzle/down/0146_alert_message_slack_user.sql";
const THREAD = ["D0123ABCD", "1766051234.000100"];

it("takes no more replies in a conversation stored without its account, up or down", async () => {
  await withMigrationDatabase(
    "alert_message_slack_user",
    "0145_run_started_index",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const run = async (file: string) => {
        for (const one of (await readFile(file, "utf8")).split(
          "--> statement-breakpoint",
        ))
          if (one.trim()) await owner.query(one);
      };
      await owner.query(
        `insert into "user"(id,name,email,provider) values('p','Person','person@example.com','google')`,
      );
      const message = async (rule: string, user?: string) => {
        const columns = user ? ",slack_user" : "";
        const values = user ? ",$4" : "";
        const { rows } = await owner.query<{ id: string }>(
          `insert into alert_message(recipient_user_id,channel,rule,period,sequence,slack_channel,slack_ts${columns})
            values('p','slack',$1,'2026-11-01',3,$2,$3${values}) returning id`,
          [rule, ...THREAD, ...(user ? [user] : [])],
        );
        return rows[0]?.id;
      };
      const event = (
        id: string | undefined,
        rule: string,
        sequence: number,
        kind: string,
        status: string,
      ) =>
        owner.query(
          `insert into alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,status,due_at,attempted_at,handle,state)
            values($1,$2,'p','slack',$3,$4,$5,now(),case when $5='sending' then now() end,
              case when $5='sending' then gen_random_uuid() end,'{}')`,
          [id, sequence, rule, kind, status],
        );
      const seed = async (prefix: string, user?: string) => {
        const waiting = await message(`${prefix} waiting`, user);
        await event(waiting, `${prefix} waiting`, 2, "changed", "pending");
        // A first message on its way and a change behind it: two first
        // messages at once are what a unique index refuses.
        const both = await message(`${prefix} both`, user);
        await event(both, `${prefix} both`, 2, "fired", "sending");
        await event(both, `${prefix} both`, 3, "changed", "pending");
      };
      const stored = async (prefix: string) =>
        (
          await owner.query<Record<string, unknown>>(
            `select m.rule,e.sequence,e.kind,e.status,m.slack_channel,m.slack_ts from alert_message m
              join alert_message_event e on e.message_id=m.id where m.rule like $1||'%' order by 1 desc,2`,
            [prefix],
          )
        ).rows;
      const released = (prefix: string) => {
        const none = { slack_channel: null, slack_ts: null };
        return [
          [`${prefix} waiting`, 2, "fired", "pending"],
          [`${prefix} both`, 2, "fired", "sending"],
          [`${prefix} both`, 3, "changed", "pending"],
        ].map(([rule, sequence, kind, status]) => ({
          rule,
          sequence,
          kind,
          status,
          ...none,
        }));
      };

      await seed("old");
      await run(UP);
      expect(await stored("old")).toEqual(released("old"));

      await seed("new", "U0MEMBER1");
      await owner.query(
        `insert into alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,status,reason,due_at,state)
          select id,1,recipient_user_id,channel,rule,'changed','failed','slack_user_changed',now(),'{}'
            from alert_message where rule='new both'`,
      );
      await run(DOWN);
      expect(await stored("new")).toEqual([
        released("new")[0],
        {
          ...released("new")[1],
          sequence: 1,
          kind: "changed",
          status: "failed",
        },
        ...released("new").slice(1),
      ]);
      await run(UP);
    },
  );
});
