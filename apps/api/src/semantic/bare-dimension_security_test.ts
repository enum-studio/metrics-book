import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AnfraFixture,
  startAnfraFixtureWithSemantics,
} from "../../test/anfra-fixture.js";

// The catalog gives a dimension written without a `definition` the policy
// tags of the column of its own name (stack/runner catalog/policy_tags.py).
// That holds only while the pinned anfra reads exactly that column, so this
// compiles such dimensions on it. An anfra that reads anything else fails
// here, and the catalog must give them every tag of their model again.

const ORDERS = "fct_orders_base__orders";
const DEFINED = "definition: @sql {{ #SOURCE.sales_channel }};;";

let anfra: AnfraFixture;
beforeAll(async () => {
  anfra = await startAnfraFixtureWithSemantics((root) => {
    const file = join(root, "models/orders_base", `${ORDERS}.model.aml`);
    const text = readFileSync(file, "utf8");
    if (text.split(DEFINED).length !== 2)
      throw new Error("The orders model no longer defines sales_channel once");
    writeFileSync(
      file,
      text
        .replace(DEFINED, "")
        .replace(/\}\s*$/u, () =>
          [
            `  dimension zz_defined { label: 'A' type: 'text' ${DEFINED} }`,
            "  dimension zz_no_column { label: 'B' type: 'text' }",
            "  dimension Channel { label: 'C' type: 'text' }",
            "}\n",
          ].join("\n"),
        ),
    );
  });
}, 240_000);
afterAll(() => {
  anfra.close();
});

/** The plan's SQL without its comments, which name the field asked for. */
const compiled = async (dimension: string) => {
  const { sql } = await anfra.engine.compile({
    dataset: "ecommerce_sales",
    aql: `explore { dimensions { x: ${ORDERS}.${dimension} } }`,
  });
  return sql.replace(/^--.*\n/gmu, "");
};

it("reads a dimension without a definition as the column of its own name, and nothing else", async () => {
  const bare = await compiled("sales_channel");
  expect(bare).toContain('"sales_channel"');
  // Byte for byte the SQL of the dimension that names the column.
  expect(bare).toBe(await compiled("zz_defined"));
});

it("takes the name as written: no column is looked up, guessed or matched by case", async () => {
  expect(await compiled("zz_no_column")).toContain('"zz_no_column"');
  const cased = await compiled("Channel");
  expect(cased).toContain('"Channel"');
  expect(cased).not.toContain('"channel"');
});
