import { readFile } from "node:fs/promises";
import type pg from "pg";
import { expect, it } from "vitest";
import { z } from "zod";
import { withMigrationDatabase } from "../../test/migration-database.js";

const LAST_OF_0_5 = "0157_ask_limits";
const LAST_OF_0_6 = "0179_assistant_request";

const journal = async () =>
  z
    .object({
      entries: z.array(z.object({ tag: z.string(), when: z.number() })),
    })
    .parse(JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8")))
    .entries;

/** What the database holds, each part as sorted lines. A column's place in its table is left out: a column that comes back stands last. */
async function shape(client: pg.Client): Promise<Record<string, string[]>> {
  const schemas =
    "n.nspname not like 'pg\\_%' and n.nspname not in ('information_schema','drizzle')";
  const own = (catalog: string, id: string) =>
    `not exists (select from pg_depend d where d.classid='${catalog}'::regclass and d.objid=${id} and d.deptype='e')`;
  const parts = {
    tables: `select n.nspname||'.'||c.relname||' '||c.relkind::text||' '||pg_get_userbyid(c.relowner)||' '||c.relrowsecurity::text||' '||
        coalesce((select string_agg(a::text,',' order by a::text) from unnest(c.relacl) a),'') as line
      from pg_class c join pg_namespace n on n.oid=c.relnamespace where ${schemas} and c.relkind in ('r','v','S','p') and ${own("pg_class", "c.oid")}`,
    columns: `select c.relname||'.'||a.attname||' '||format_type(a.atttypid,a.atttypmod)||' '||a.attnotnull::text||' '||
        coalesce(pg_get_expr(d.adbin,d.adrelid),'')||' '||coalesce((select string_agg(x::text,',' order by x::text) from unnest(a.attacl) x),'') as line
      from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace
      left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
      where ${schemas} and c.relkind in ('r','v','p') and a.attnum>0 and not a.attisdropped and ${own("pg_class", "c.oid")}`,
    constraints: `select conrelid::regclass::text||' '||conname||' '||convalidated::text||' '||pg_get_constraintdef(o.oid) as line
      from pg_constraint o join pg_namespace n on n.oid=o.connamespace where ${schemas}`,
    indexes: `select pg_get_indexdef(i.indexrelid) as line from pg_index i join pg_class c on c.oid=i.indexrelid
      join pg_namespace n on n.oid=c.relnamespace where ${schemas}`,
    triggers: `select pg_get_triggerdef(t.oid)||' '||t.tgenabled::text as line from pg_trigger t join pg_class c on c.oid=t.tgrelid
      join pg_namespace n on n.oid=c.relnamespace where ${schemas} and not t.tgisinternal`,
    policies: `select schemaname||'.'||tablename||' '||policyname||' '||cmd||' '||roles::text||' '||coalesce(qual,'')||' '||coalesce(with_check,'') as line from pg_policies`,
    functions: `select p.oid::regprocedure::text||' '||pg_get_userbyid(p.proowner)||' '||
        coalesce((select string_agg(a::text,',' order by a::text) from unnest(p.proacl) a),'')||' '||
        regexp_replace(pg_get_functiondef(p.oid),'\\s+','','g') as line
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where ${schemas} and p.prokind in ('f','p') and ${own("pg_proc", "p.oid")}`,
  };
  const found: Record<string, string[]> = {};
  for (const [part, sql] of Object.entries(parts))
    found[part] = (await client.query<{ line: string }>(sql)).rows
      .map(({ line }) => line)
      .toSorted();
  return found;
}

// The changelog's entry for 0.6.0 tells a person to do exactly this.
it("goes back to 0.5 by the down files and comes up to 0.6 again", async () => {
  const entries = await journal();
  const first = entries.findIndex(({ tag }) => tag === LAST_OF_0_5) + 1;
  const last = entries.findIndex(({ tag }) => tag === LAST_OF_0_6);
  const since = entries.slice(first, last + 1);
  const recorded = String(since[0]?.when);
  expect(
    await readFile("../docs/src/content/docs/changelog.md", "utf8"),
  ).toContain(
    `delete from drizzle.__drizzle_migrations where created_at >= ${recorded};`,
  );
  let before: Record<string, string[]> = {};
  await withMigrationDatabase(
    "way_back_reference",
    LAST_OF_0_5,
    async ({ owner, migrateUp }) => {
      await migrateUp();
      before = await shape(owner);
    },
  );
  await withMigrationDatabase(
    "way_back",
    LAST_OF_0_6,
    async ({ owner, migrateUp }) => {
      await migrateUp();
      const after = await shape(owner);
      for (const { tag } of since.toReversed()) {
        await owner.query("begin");
        await owner.query(await readFile(`drizzle/down/${tag}.sql`, "utf8"));
        await owner.query("commit");
      }
      expect(await shape(owner)).toEqual(before);
      // The rows stay, so a later upgrade would find nothing to apply.
      await migrateUp();
      expect(await shape(owner)).toEqual(before);
      await owner.query(
        `delete from drizzle.__drizzle_migrations where created_at >= ${recorded}`,
      );
      await migrateUp();
      expect(await shape(owner)).toEqual(after);
    },
  );
});
