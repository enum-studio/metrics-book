import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";

// A list field's value is what a handler gets, so the database alone decides
// whether it fits (rule 3). These cases talk to Postgres with no api in front.

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
afterAll(() => owner.end());

const OPTIONS = ["mon", "tue", "wed"];
const LIST = { name: "days", type: "list", options: OPTIONS };
const FETCHED = { name: "days", type: "list" };

const problem = async (field: object, fields: object) =>
  (
    await owner.query<{ problem: unknown }>(
      "select declared_fields_problem('a',$1,$2) as problem",
      [JSON.stringify([field]), JSON.stringify(fields)],
    )
  ).rows[0]?.problem;

it.each([
  [LIST, []],
  [LIST, ["mon", "wed"]],
  [LIST, OPTIONS],
  [{ ...LIST, required: true }, ["tue"]],
  [{ ...LIST, min: 2, max: 2 }, ["mon", "tue"]],
  [FETCHED, ["anything", "x".repeat(200)]],
  [FETCHED, Array.from({ length: 50 }, (_, at) => String(at))],
])("takes %j with %j", async (field, days) => {
  expect(await problem(field, { days })).toBeNull();
});

it("leaves an optional list out and asks for a required one", async () => {
  expect(await problem(LIST, {})).toBeNull();
  expect(await problem({ ...LIST, required: true }, {})).toMatchObject({
    code: "records.field_required",
  });
});

it.each([
  [LIST, "mon", "records.field_type", "mon"],
  [LIST, { mon: true }, "records.field_type", { mon: true }],
  [LIST, ["mon", 1], "records.field_type", ["mon", 1]],
  [LIST, ["mon", null], "records.field_type", ["mon", null]],
  [LIST, [["mon"]], "records.field_type", [["mon"]]],
  [{ ...LIST, required: true }, [], "records.choice_count", 0],
  [{ ...LIST, min: 2 }, ["mon"], "records.choice_count", 1],
  [{ ...LIST, max: 1 }, ["mon", "tue"], "records.choice_count", 2],
  [LIST, ["mon", "tue", "wed", "mon"], "records.choice_count", 4],
  [LIST, ["mon", "mon"], "records.choice_repeated", "mon"],
  [FETCHED, ["a", "a"], "records.choice_repeated", "a"],
  [LIST, ["mon", "sun"], "records.choice_unknown", "sun"],
  [LIST, ["Mon"], "records.choice_unknown", "Mon"],
  [FETCHED, ["x".repeat(201)], "records.field_too_long", 201],
  [
    FETCHED,
    Array.from({ length: 51 }, (_, at) => String(at)),
    "records.choice_count",
    51,
  ],
])("refuses %j with %j", async (field, days, code, value) => {
  expect(await problem(field, { days })).toMatchObject({
    code,
    field: "days",
    value,
  });
});

it("stays stable, on its own search path and closed to every role but its owner's callers", async () => {
  const { rows } = await owner.query(
    `select p.provolatile as volatility, p.prosecdef as definer, p.proconfig as config,
        exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where a.grantee=0) as public
      from pg_proc p where p.oid='public.declared_fields_problem(text,jsonb,jsonb)'::regprocedure`,
  );
  expect(rows).toEqual([
    {
      volatility: "s",
      definer: false,
      config: ["search_path=pg_catalog, public"],
      public: false,
    },
  ]);
});
