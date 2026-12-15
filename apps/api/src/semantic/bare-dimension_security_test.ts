import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AnfraFixture,
  startAnfraFixtureWithSemantics,
  startPostgresWarehouseAnfraFixture,
} from "../../test/anfra-fixture.js";
import { superuserUrl } from "../../test/database.js";

// The catalog gives a dimension written without a `definition` the policy
// tags of the column of its own name (stack/runner catalog/policy_tags.py).
// That holds only while the pinned anfra reads exactly that column, so this
// compiles such dimensions on it, for both warehouses. An anfra that reads
// anything else fails here, and the catalog must give them every tag of their
// model again.

const ORDERS = "fct_orders_base__orders";
/** One column of each type a dimension may have. */
const COLUMNS = {
  sales_channel: "text",
  order_number: "number",
  order_created_date: "date",
  order_created_timestamp: "datetime",
  is_cancelled_order: "truefalse",
};
const defined = (column: string) =>
  `definition: @sql {{ #SOURCE.${column} }};;`;

/** The orders model, with those dimensions bare and a defined twin of each. */
function changeOrders(root: string) {
  const file = join(root, "models/orders_base", `${ORDERS}.model.aml`);
  let text = readFileSync(file, "utf8");
  for (const column of Object.keys(COLUMNS)) {
    if (text.split(defined(column)).length !== 2)
      throw new Error(`The orders model no longer defines ${column} once`);
    text = text.replace(defined(column), "");
  }
  writeFileSync(
    file,
    text.replace(/\}\s*$/u, () =>
      [
        ...Object.entries(COLUMNS).map(
          ([column, type]) =>
            `  dimension zz_${column} { label: 'A' type: '${type}' ${defined(column)} }`,
        ),
        "  dimension zz_no_column { label: 'B' type: 'text' }",
        "  dimension Channel { label: 'C' type: 'text' }",
        "}\n",
      ].join("\n"),
    ),
  );
}

/** The worker's database, which anfra connects to as it starts; it reads no table. */
async function onPostgres(semanticRoot: string) {
  const owner = new pg.Pool({ connectionString: superuserUrl(), max: 1 });
  try {
    const { rows } = await owner.query<{ name: string }>(
      "select current_database() as name",
    );
    const name = rows[0]?.name ?? "";
    await owner.query(
      "do $$ begin execute format('grant connect on database %I to warehouse_reader', current_database()); end $$",
    );
    return await startPostgresWarehouseAnfraFixture(name, semanticRoot);
  } finally {
    await owner.end();
  }
}

describe.each(["duckdb", "postgres"])("on %s", (warehouse) => {
  let anfra: AnfraFixture;
  beforeAll(async () => {
    anfra = await startAnfraFixtureWithSemantics(
      changeOrders,
      warehouse === "postgres" ? onPostgres : undefined,
    );
  }, 240_000);
  afterAll(() => {
    anfra.close();
  });

  /** The SQL of a query without its comments, which name the field asked for. */
  const compiled = async (aql: string) =>
    (
      await anfra.engine.compile({ dataset: "ecommerce_sales", aql })
    ).sql.replace(/^--.*\n/gmu, "");
  const shown = (name: string) =>
    compiled(`explore { dimensions { x: ${ORDERS}.${name} } }`);

  it.each(Object.keys(COLUMNS))(
    "reads %s without a definition as the column of its own name, and nothing else",
    async (column) => {
      const bare = await shown(column);
      expect(bare).toContain(`"${column}"`);
      // Byte for byte the SQL of the dimension that names the column.
      expect(bare).toBe(await shown(`zz_${column}`));
    },
  );

  it("reads the same column inside an aggregate and a filter", async () => {
    const query = (prefix: string) =>
      `explore { measures { n: count_distinct(${ORDERS}.${prefix}sales_channel) } filters { ${ORDERS}.${prefix}order_created_date >= @2026-01-01 } }`;
    const bare = await compiled(query(""));
    expect(bare).toContain('"sales_channel"');
    expect(bare).toBe(await compiled(query("zz_")));
  });

  it("takes the name as written: no column is looked up, guessed or matched by case", async () => {
    expect(await shown("zz_no_column")).toContain('"zz_no_column"');
    const cased = await shown("Channel");
    expect(cased).toContain('"Channel"');
    expect(cased).not.toContain('"channel"');
  });
});
