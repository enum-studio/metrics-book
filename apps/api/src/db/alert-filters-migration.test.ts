import { readFile } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { z } from "zod";
import { alertCondition } from "../access/page-catalog.js";
import { roleUrl } from "../../test/database.js";
import { withMigrationDatabase } from "../../test/migration-database.js";

const statements = async (file: string) =>
  (await readFile(file, "utf8"))
    .split("--> statement-breakpoint")
    .map((one) => one.trim())
    .filter(Boolean);

const DATABASE = "alert_filters_round_trip";
const UP = "drizzle/0143_alert_filters.sql";
const DOWN = "drizzle/down/0143_alert_filters.sql";
const FIELD = "shop.country";
const OLD_KEYS = [
  "condition",
  "enabled",
  "grain",
  "label",
  "metric",
  "severity",
];

// Every shape the API's reader refuses (alert-fields.ts): the database refuses
// it too, so one bad row cannot fail its whole dataset's batch.
const BAD_FILTERS: [string, unknown][] = [
  ["not an array", { field: FIELD, values: ["DK"] }],
  [
    "six filters",
    Array.from({ length: 6 }, (_, i) => ({
      field: `shop.f${String(i)}`,
      values: ["a"],
    })),
  ],
  ["no values", [{ field: FIELD, values: [] }]],
  [
    "21 values",
    [{ field: FIELD, values: Array.from({ length: 21 }, (_, i) => i) }],
  ],
  ["an empty value", [{ field: FIELD, values: [""] }]],
  ["a 201-character value", [{ field: FIELD, values: ["ø".repeat(201)] }]],
  ["a duplicate value", [{ field: FIELD, values: ["DK", "DK"] }]],
  ["a duplicate number", [{ field: FIELD, values: [1, 1.0] }]],
  [
    "one field in two filters",
    [
      { field: FIELD, values: ["DK"] },
      { field: FIELD, values: ["SE"] },
    ],
  ],
  ["a C1 control character", [{ field: FIELD, values: ["a\u0085b"] }]],
  ["a tab", [{ field: FIELD, values: ["a\tb"] }]],
  // What a budget split value refuses that renders as nothing (Cf, fillers,
  // variation selectors), so a value that reads "DK" is "DK".
  ["a zero-width space", [{ field: FIELD, values: ["D\u200BK"] }]],
  ["a bidi override", [{ field: FIELD, values: ["\u202EDK"] }]],
  ["a byte order mark", [{ field: FIELD, values: ["DK\uFEFF"] }]],
  ["a variation selector", [{ field: FIELD, values: ["DK\uFE0F"] }]],
  ["a Hangul filler", [{ field: FIELD, values: ["DK\u3164"] }]],
  ["a tag character", [{ field: FIELD, values: ["DK\u{E0041}"] }]],
  ["a null value", [{ field: FIELD, values: [null] }]],
  ["an object value", [{ field: FIELD, values: [{ a: 1 }] }]],
  ["an operator", [{ field: FIELD, values: ["DK"], op: "!=" }]],
  ["an upper-case field", [{ field: "Shop.country", values: ["DK"] }]],
  [
    "a 201-character field",
    [{ field: `shop.${"c".repeat(196)}`, values: ["DK"] }],
  ],
];
// The API before 0143 read every history snapshot with exactly these keys and
// refused any other (team-alerts.ts at that version), in the team list's
// latest change and in history.
const olderSnapshot = z.strictObject({
  label: z.string().nullable(),
  metric: z.string().nullable(),
  condition: alertCondition.nullable(),
  grain: z.enum(["day", "week", "month"]),
  severity: z.enum(["info", "warning", "critical"]),
  enabled: z.boolean(),
});
const olderHistory = z.object({
  actor: z.object({ id: z.string(), name: z.string().nullable() }),
  action: z.enum(["create", "update", "pause", "resume", "delete"]),
  at: z.string(),
  before: olderSnapshot.nullable(),
  after: olderSnapshot.nullable(),
});
const SNAPSHOT = {
  label: "Bad",
  metric: "shop.orders",
  condition: { above: 5 },
  grain: "day",
  severity: "warning",
  enabled: true,
};
const BAD_BREAKDOWNS = ["Shop.country", "country", `shop.${"c".repeat(196)}`];
const GOOD_FILTERS = [
  // A space inside a value stays: a stored value may hold one.
  {
    field: FIELD,
    values: ["DK", "ø".repeat(200), "Côte d\u2019Ivoire", "a\u00A0b"],
  },
  { field: "shop.is_test", values: [false] },
  { field: "shop.items", values: [1, 2.5] },
];

it("adds filters and a breakdown, refuses what the API cannot read and rolls back to the older shape", async () => {
  await withMigrationDatabase(
    DATABASE,
    "0142_record_written_xact",
    async ({ owner, migrateUp }) => {
      await migrateUp();
      await owner.query(
        'insert into "user"(id,name,email,provider) values($1,$2,$3,$4)',
        ["p", "Person", "person@example.com", "google"],
      );
      await owner.query(`grant connect on database ${DATABASE} to api_rw`);
      const run = async (file: string) => {
        for (const sql of await statements(file)) await owner.query(sql);
      };
      const state = async () => ({
        functions: (
          await owner.query<{ name: string; body: string; acl: string }>(
            `select p.oid::regprocedure::text as name, pg_get_functiondef(p.oid) as body, coalesce(p.proacl::text,'') as acl
               from pg_proc p where p.pronamespace='public'::regnamespace
                and p.proname in ('team_alert_apply','team_alert_snapshot','team_alert_action') order by 1`,
          )
        ).rows,
        grants: (
          await owner.query<{ grant: string }>(
            `select table_name||'.'||column_name||':'||grantee||':'||privilege_type as grant from information_schema.column_privileges
              where table_schema='public' and table_name in ('personal_alert_rule','team_alert_rule','team_alert_change')
                and grantee not in ('migrator','postgres') order by 1`,
          )
        ).rows.map((row) => row.grant),
      });
      // Rules and history from before 0143 keep their exact form.
      await owner.query(
        `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity) values('p','Old','shop.orders','{"above":5}','day','warning')`,
      );
      const old = await owner.query<{ id: string }>(
        `insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by) values('viewer','Old','shop.orders','{"above":5}','day','warning','p','p') returning id`,
      );
      const oldId = old.rows[0]?.id;
      await owner.query(
        `insert into team_alert_change(rule_id,role,actor,action,"before","after") values($1,'viewer','p','create',null,
          '{"label":"Old","metric":"shop.orders","condition":{"above":5},"grain":"day","severity":"warning","enabled":true}')`,
        [oldId],
      );
      const before = await state();

      await run(UP);
      const up = await state();
      // The checks run as the role that writes a rule, api_rw, and no other.
      const checks = await owner.query<{ name: string; acl: string }>(
        `select p.proname as name, coalesce(p.proacl::text,'') as acl from pg_proc p
          where p.pronamespace='public'::regnamespace and p.proname in ('alert_filters_valid','alert_field_valid') order by 1`,
      );
      expect(checks.rows.map((row) => row.name)).toEqual([
        "alert_field_valid",
        "alert_filters_valid",
      ]);
      for (const { name, acl } of checks.rows) {
        expect(acl, name).toMatch(/(^|[{,])api_rw=X\//u);
        expect(acl, name).not.toMatch(/(^|[{,])=X\//u);
      }
      const kept = await owner.query<{ filters: unknown; breakdown: unknown }>(
        "select filters,breakdown from personal_alert_rule union all select filters,breakdown from team_alert_rule",
      );
      expect(kept.rows).toEqual([
        { filters: [], breakdown: null },
        { filters: [], breakdown: null },
      ]);
      expect(
        (
          await owner.query<{ after: Record<string, unknown> }>(
            'select "after" from team_alert_change',
          )
        ).rows[0]?.after,
      ).not.toHaveProperty("filters");

      // As api_rw, the role the API runs as: a personal alert with filters
      // is made, never edited, and team alerts change only through
      // team_alert_apply.
      const apiUrl = new URL(roleUrl("api_rw"));
      apiUrl.pathname = DATABASE;
      const api = new pg.Client({ connectionString: apiUrl.href });
      await api.connect();
      try {
        const created = await api.query<{ id: string }>(
          `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,filters,breakdown)
            values('p','Filtered','shop.orders','{"above":5}','day','warning',$1::jsonb,'shop.channel') returning id`,
          [JSON.stringify(GOOD_FILTERS)],
        );
        expect(created.rows).toHaveLength(1);
        await expect(
          api.query(
            `update personal_alert_rule set filters='[]'::jsonb where id=$1`,
            [created.rows[0]?.id],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          api.query(
            `update personal_alert_rule set breakdown=null where id=$1`,
            [created.rows[0]?.id],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          api.query(
            `insert into team_alert_rule(role,label,metric,condition,grain,severity,filters,created_by,updated_by)
              values('viewer','X','shop.orders','{"above":5}','day','warning','[]','p','p')`,
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          api.query(`update team_alert_rule set filters='[]'::jsonb`),
        ).rejects.toMatchObject({ code: "42501" });
      } finally {
        await api.end();
      }

      const personal = (filters: unknown, breakdown: string | null = null) =>
        owner.query(
          `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,filters,breakdown) values('p','Bad','shop.orders','{"above":5}','day','warning',$1::jsonb,$2)`,
          [JSON.stringify(filters), breakdown],
        );
      const team = (filters: unknown, breakdown: string | null = null) =>
        owner.query(
          `insert into team_alert_rule(role,label,metric,condition,grain,severity,filters,breakdown,created_by,updated_by) values('viewer','Bad','shop.orders','{"above":5}','day','warning',$1::jsonb,$2,'p','p')`,
          [JSON.stringify(filters), breakdown],
        );
      for (const [table, insert] of [
        ["personal_alert_rule", personal],
        ["team_alert_rule", team],
      ] as const) {
        for (const [name, filters] of BAD_FILTERS)
          await expect(
            insert(filters),
            `${table}: ${name}`,
          ).rejects.toMatchObject({
            code: "23514",
            constraint: `${table}_filters`,
          });
        for (const breakdown of BAD_BREAKDOWNS)
          await expect(
            insert([], breakdown),
            `${table}: ${breakdown}`,
          ).rejects.toMatchObject({
            code: "23514",
            constraint: `${table}_breakdown`,
          });
      }
      const filtered = await team(GOOD_FILTERS, "shop.channel");
      expect(filtered.rowCount).toBe(1);

      // Down stops while a rule, or a live rule's history, holds either.
      await expect(run(DOWN)).rejects.toThrow(/still has filters/);
      const live = await owner.query<{ id: string }>(
        `update team_alert_rule set filters='[]'::jsonb, breakdown=null where label='Bad' returning id`,
      );
      await owner.query(
        `insert into team_alert_change(rule_id,role,actor,action,"before","after") values($1,'viewer','p','update',$2::jsonb,$3::jsonb)`,
        [
          live.rows[0]?.id,
          JSON.stringify({
            ...SNAPSHOT,
            filters: GOOD_FILTERS,
            by: "shop.channel",
          }),
          JSON.stringify({ ...SNAPSHOT, filters: [], by: null }),
        ],
      );
      await owner.query(
        "delete from personal_alert_rule where filters<>'[]'::jsonb or breakdown is not null",
      );
      await expect(run(DOWN)).rejects.toThrow(/history still holds/);
      // A deleted rule's history keeps its snapshots, but loses both keys.
      await owner.query("delete from team_alert_rule where id=$1", [
        live.rows[0]?.id,
      ]);
      await owner.query(
        `insert into team_alert_change(rule_id,role,actor,action,"before","after") values($1,'viewer','p','update',$2::jsonb,$2::jsonb)`,
        [
          oldId,
          JSON.stringify({
            label: "Old",
            metric: "shop.orders",
            condition: { above: 5 },
            grain: "day",
            severity: "warning",
            enabled: true,
            filters: [],
            by: null,
          }),
        ],
      );
      await run(DOWN);
      const history = await owner.query<{
        before: Record<string, unknown> | null;
        after: Record<string, unknown> | null;
      }>('select "before","after" from team_alert_change order by id');
      for (const row of history.rows)
        for (const snapshot of [row.before, row.after])
          if (snapshot)
            expect(
              Object.keys(snapshot).filter(
                (key) => key === "filters" || key === "by",
              ),
            ).toEqual([]);
      expect(Object.keys(history.rows[0]?.after ?? {}).sort()).toEqual(
        OLD_KEYS,
      );
      expect(await state()).toEqual(before);
      // The older API's history read takes every row, a deleted rule's too.
      const older = await owner.query<{ change: unknown }>(
        `select jsonb_build_object('actor',jsonb_build_object('id',h.actor,'name',u.name),'action',h.action,'at',h.at,'before',h.before,'after',h.after) as change from team_alert_change h left join "user" u on u.id=h.actor order by h.id`,
      );
      expect(older.rows.length).toBe(3);
      for (const row of older.rows)
        expect(olderHistory.safeParse(row.change).error).toBeUndefined();
      await expect(
        owner.query("select filters from team_alert_rule"),
      ).rejects.toMatchObject({ code: "42703" });

      await run(UP);
      expect(await state()).toEqual(up);
      expect((await personal(GOOD_FILTERS, "shop.channel")).rowCount).toBe(1);
    },
  );
});
