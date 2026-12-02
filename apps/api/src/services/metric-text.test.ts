import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { type Fixture, seedCatalog } from "../../test/catalog-fixture.js";
import { roleUrl } from "../../test/database.js";
import { metricText } from "./metric-text.js";

const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
let fixture: Fixture;
beforeEach(async () => {
  fixture = await seedCatalog(pool);
});
afterEach(async () => fixture.remove());
afterAll(async () => pool.end());

it.each(["prose", "aql"] as const)(
  "preserves only two-part source column interpolation in %s",
  async (mode) => {
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) values ('raw_table:raw.store_visits', 'raw_table', 'raw', 'store_visits', '{}'), ('raw_table:raw.supplier_costs', 'raw_table', 'raw', 'supplier_costs', '{}'), ('model:hidden_model', 'model', 'semantic', 'hidden_model', '{}')",
    );
    const redact = await metricText(fixture.db, [[fixture.sales], []]);
    for (const [input, expected] of [
      ["{{ #SOURCE.store_visits }}", "{{ #SOURCE.store_visits }}"],
      ["{{#SOURCE.supplier_costs}}", "{{#SOURCE.supplier_costs}}"],
      ["{{ #source.STORE_VISITS }}", "{{ #source.STORE_VISITS }}"],
      ["{{ #SOURCE.a.b }}", "{{ #another metric }}"],
      ["{{ #SOURCE.hidden_model.col }}", "{{ #another metric }}"],
      ["#SOURCE.store_visits", "#another metric"],
      ["{{ SOURCE.store_visits }}", "{{ another metric }}"],
      ["{{ #model:SOURCE.store_visits }}", "{{ #another metric }}"],
      ["{{ #not_source.store_visits }}", "{{ #another metric }}"],
      ["{{ #hidden_model.col }}", "{{ #another metric }}"],
    ] as const)
      expect
        .soft(redact(input, fixture.id.netSales, mode), input)
        .toBe(expected);
  },
);

it("keeps prose shapes whole and AQL strict", async () => {
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  for (const [input, prose, aql] of [
    ["e.g.", "e.g.", "another metric."],
    [
      "i.e. a.m. U.S.",
      "i.e. a.m. U.S.",
      "another metric. another metric. another metric.",
    ],
    ["marts.yml", "marts.yml", "another metric"],
    ["cost.csv", "cost.csv", "another metric"],
    ["Shopify.com", "Shopify.com", "another metric"],
    ["data@example.com", "data@example.com", "data@another metric"],
    ["0.5 v1.2", "0.5 v1.2", "0.5 v1.2"],
    ["other_model.col", "another metric", "another metric"],
    ["foo.bar", "another metric", "another metric"],
    [
      "{{other_model.col}} other_model.col",
      "{{another metric}} another metric",
      "{{another metric}} another metric",
    ],
    ["{{ marts.yml }}", "{{ another metric }}", "{{ another metric }}"],
  ] as const) {
    expect.soft(redact(input, fixture.id.netSales), input).toBe(prose);
    expect.soft(redact(input, fixture.id.netSales, "aql"), input).toBe(aql);
  }
  for (const ending of "yml yaml json csv tsv md sql aml aql py ts js html txt parquet com org net io ai dev co eu uk dk de".split(
    " ",
  ))
    expect
      .soft(
        redact(`example.${ending.toUpperCase()}`, fixture.id.netSales),
        ending,
      )
      .toBe(`example.${ending.toUpperCase()}`);
  expect(
    redact(
      "// marts.yml e.g. data@example.com\nShopify.com",
      fixture.id.netSales,
      "aql",
    ),
  ).toBe("// marts.yml e.g. data@example.com\nanother metric");
});

it.each(["prose", "aql"] as const)(
  "keeps AML keywords and rejects unknown interpolated references in %s",
  async (mode) => {
    const redact = await metricText(fixture.db, [[fixture.sales], []]);
    const model = fixture.id.salesModel.slice("model:".length);
    for (const [input, expected] of [
      ["{{ #SOURCE.x }}", "{{ #SOURCE.x }}"],
      ["{{#SOURCE.id}} = 1", "{{#SOURCE.id}} = 1"],
      ["{{ #SOURCE.${column} }}", "{{ #SOURCE.${column} }}"],
      ["{{ #source.x }}", "{{ #source.x }}"],
      ["{{ #not_source.x }}", "{{ #another metric }}"],
      ["{{ unclosed\n#old.secret_margin", "{{ unclosed\n#another metric"],
      ["model:secret_margin.csv", "another metric"],
      ["template:missing@1/secret_margin.csv", "another metric"],
      ["@model:secret_margin.x", "@another metric"],
      ["{{ #model:source.x }}", "{{ #another metric }}"],
      ["{{ other_model.col }}", "{{ another metric }}"],
      [
        "{{other_model.col}} other_model.col",
        "{{another metric}} another metric",
      ],
      [`{{ ${model}.channel }}`, `{{ ${model}.channel }}`],
    ] as const)
      expect
        .soft(redact(input, fixture.id.netSales, mode), input)
        .toBe(expected);
  },
);

it.each(["prose", "aql"] as const)(
  "keeps interpolation state within each call in %s",
  async (mode) => {
    const redact = await metricText(fixture.db, [[fixture.sales], []]);
    redact("{{", fixture.id.netSales, mode);
    expect(redact("#SOURCE.x", fixture.id.margin, mode)).toBe(
      "#another metric",
    );
  },
);
