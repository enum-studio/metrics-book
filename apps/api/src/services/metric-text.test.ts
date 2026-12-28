import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { sentence } from "@metrics-book/charts";
import {
  type Fixture,
  seedCatalog,
  seedMetricLinks,
} from "../../test/catalog-fixture.js";
import { roleUrl } from "../../test/database.js";
import { metricText, shortTextFor } from "./metric-text.js";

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

it("reads a hidden key in italics, in bold or escaped as the key it shows", async () => {
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  const hidden = `${fixture.prefix}_margin`;
  const own = `${fixture.prefix}_net_sales`;
  const escaped = (key: string) => key.replaceAll("_", "\\_");
  for (const [input, expected] of [
    [`_${hidden}_`, "_another metric_"],
    [`__${hidden}__: SECRET`, "__another metric__: SECRET"],
    [`(_${hidden}_)`, "(_another metric_)"],
    [escaped(hidden), "another metric"],
    [`_${escaped(hidden)}_`, "_another metric_"],
    [`\\_${escaped(hidden)}\\_`, "\\_another metric\\_"],
    [`_finance.${hidden}_`, "another metric"],
    [`_${own}_ ${escaped(own)}`, `_${own}_ ${escaped(own)}`],
    ["_not a key_ __bold__ a\\_b", "_not a key_ __bold__ a\\_b"],
    [`_see dimension:${hidden}_`, "_see another metric_"],
  ] as const)
    expect.soft(redact(input, fixture.id.netSales), input).toBe(expected);
});

it("keeps a node's own key that begins with an underscore, and hides one in bold", async () => {
  const hidden = `${fixture.prefix}_margin`;
  const field = `dbt_column:${fixture.id.salesModel.slice("model:".length)}._${hidden}`;
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, datasets, dataset) values ($1, 'dbt_column', 'staging', $2, $3, null), ($4, 'metric', 'semantic', '_priv', $5, $6)",
    [
      field,
      `_${hidden}`,
      [fixture.sales],
      `metric:${fixture.finance}._priv`,
      [fixture.finance],
      fixture.finance,
    ],
  );
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  expect(redact(`column _${hidden} here`, field)).toBe(
    `column _${hidden} here`,
  );
  for (const [input, expected] of [
    ["__priv__ and ___priv__", "__another metric__ and ___another metric__"],
    ["__priv_ and _priv", "__another metric_ and another metric"],
    ["\\_priv and \\_priv\\_", "another metric and \\_another metric\\_"],
    ["dimension:_priv\\_", "another metric\\_"],
    ["\\_\\_priv", "\\_\\_another metric"],
  ] as const)
    expect.soft(redact(input, fixture.id.netSales), input).toBe(expected);
});

it("reads a long run of underscores in one pass", async () => {
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  for (const run of ["_", "\\_"]) {
    const text = `a${run.repeat(100_000)}b`;
    const started = performance.now();
    expect(redact(text, fixture.id.netSales) === text).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});

it("reads a link in short text as its words, and cuts none in its address", async () => {
  const key = (id: string) => id.slice(id.lastIndexOf(".") + 1);
  const link = (words: string, dataset: string, id: string) =>
    `[${words}](/catalog/metrics/${dataset}/${key(id)})`;
  const net = link("sales excl. VAT", fixture.sales, fixture.id.netSales);
  const margin = link("what is left", fixture.finance, fixture.id.margin);
  const sales = await shortTextFor(fixture.db, [[fixture.sales], []]);
  const both = await shortTextFor(fixture.db, [
    [fixture.sales, fixture.finance],
    [],
  ]);
  const text = `See ${margin}, then ${net}. More after it.`;
  expect(sales(text, fixture.id.netSales, "whole")).toBe(
    "See another metric, then sales excl. VAT. More after it.",
  );
  expect(both(text, fixture.id.netSales, "whole")).toBe(
    "See what is left, then sales excl. VAT. More after it.",
  );
  // A full stop in a link's words ends no sentence.
  expect(sales(text, fixture.id.netSales)).toBe(
    "See another metric, then sales excl. VAT.",
  );
  // The address takes none of a summary's 240 characters.
  const near = `${"y ".repeat(110)}${net}`;
  expect(sales(near, fixture.id.netSales, "anchor")).toBe(
    `${"y ".repeat(110)}sales excl. VAT`,
  );
});

it("reads each reference in short text as the name its reader may see", async () => {
  await seedMetricLinks(fixture);
  const key = (id: string) => id.slice(id.lastIndexOf(".") + 1);
  const linked = `See [[${key(fixture.id.margin)}]]. More after it.`;
  // A reader of sales alone: the finance metric stays withheld, its name too.
  const sales = await shortTextFor(fixture.db, [[fixture.sales], []]);
  expect(sales(linked, fixture.id.netSales)).toBe("See another metric.");
  // A reader of both reads its name, and the whole text when asked for it.
  const both = await shortTextFor(fixture.db, [
    [fixture.sales, fixture.finance],
    [],
  ]);
  expect(both(linked, fixture.id.netSales)).toBe(
    "See Restricted finance metric.",
  );
  expect(both(linked, fixture.id.netSales, "whole")).toBe(
    "See Restricted finance metric. More after it.",
  );
  // A key with its dataset names that dataset's metric, cut as an anchor too.
  expect(
    both(
      `See [[${fixture.finance}.${key(fixture.id.margin)}]].`,
      fixture.id.netSales,
      "anchor",
    ),
  ).toBe("See Restricted finance metric.");
  expect(
    sales(
      `See [[${fixture.finance}.${key(fixture.id.margin)}]].`,
      fixture.id.netSales,
    ),
  ).toBe("See another metric.");
  // A name longer than its key keeps a summary and an anchor within 240.
  const near = `${"y ".repeat(108)}[[${key(fixture.id.margin)}]]`;
  for (const cut of ["sentence", "anchor"] as const)
    expect(both(near, fixture.id.netSales, cut)).toBe(
      `${"y ".repeat(108)}Restricted finance…`,
    );
  // A metric AML hides reads as its key in words, not its label.
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"hidden\": true}'::jsonb where id = $1",
    [fixture.id.margin],
  );
  const hidden = await shortTextFor(fixture.db, [
    [fixture.sales, fixture.finance],
    [],
  ]);
  expect(hidden(linked, fixture.id.netSales)).toBe(
    `See ${sentence(key(fixture.id.margin))}.`,
  );
  // A link a 240-character cut left open reads as words, never brackets.
  const long = `${"x".repeat(230)} [[${key(fixture.id.netSales)}]]`;
  expect(both(long, fixture.id.margin)).toBe(
    `${"x".repeat(230)} ${sentence(key(fixture.id.netSales).slice(0, 7))}`,
  );
});
