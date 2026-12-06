import { afterAll, beforeAll, expect, it } from "vitest";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import { templateMetadata } from "../../test/warning-decisions.js";
import { AnfraError } from "../semantic/engine.js";
import type { ShowDataset } from "../semantic/types.js";
import { nestedModels, provablyUnrelated } from "./query.js";

// provablyUnrelated decides from definitions and relationships which queries
// anfra refuses with "Relationship not found", so the api can refuse them
// before anfra compiles them. Every template dataset's metrics, grouped by the
// models they aggregate twice and each breakdown model, compile once each on
// the pinned anfra, in the warning oracle's shape: one representative per
// group, so a new pin that refuses or answers differently fails here by name,
// in about a hundred compiles. Measured on anfra 0.24.0 over every metric and
// two fields of every model of every dataset, with and without the oracle's
// date filter (2,862 compiles, 104 refused), and every pair of models of each
// dataset under its first metric (150 compiles, 57 refused): every one was
// decided alike.
const DATE = "dim_ecommerce_high_level__dates.calendar_date";
const RETURNS = "fct_orders_base__returns.return_reason";
const COSTS = "fct_orders_base__order_costs.order_cost_type";

type Case = {
  name: string;
  dataset: string;
  metric: string;
  breakdowns: string[];
};

let fixture: Awaited<ReturnType<typeof warmAnfraFixture>>;
const metadata = templateMetadata();
const definitions = new Map<string, ShowDataset>();
const cases: Case[] = [];
beforeAll(async () => {
  fixture = await warmAnfraFixture();
  const { object } = await fixture.engine.show({});
  if (object.kind !== "repo") throw new Error("anfra showed no repo");
  for (const { name: dataset } of object.datasets) {
    const { object: shown } = await fixture.engine.show({ dataset });
    if (shown.kind !== "dataset") throw new Error(`Missing ${dataset}`);
    definitions.set(dataset, shown);
    const groups = new Set<string>();
    for (const { name: metric } of shown.metrics ?? []) {
      const nested = [...(nestedModels(shown, metric) ?? ["unread"])].sort();
      for (const model of shown.models ?? []) {
        const field = model.fields.find(
          (each) => each.role === "dimension" && !each.hidden,
        );
        if (!field) continue;
        const group = JSON.stringify([nested, model.name]);
        if (groups.has(group)) continue;
        groups.add(group);
        cases.push({
          name: `${dataset}: ${metric} by ${model.name}`,
          dataset,
          metric,
          breakdowns: [`${model.name}.${field.name}`],
        });
      }
    }
    // Two breakdowns: one pair of models the api refuses and one it sends.
    const context = metadata.find((each) => each.dataset === dataset);
    const metric = shown.metrics?.[0]?.name;
    if (!context || !metric) continue;
    const fields = (shown.models ?? []).flatMap((model) =>
      model.fields
        .filter((each) => each.role === "dimension" && !each.hidden)
        .slice(0, 1)
        .map((each) => `${model.name}.${each.name}`),
    );
    const pairs = fields.flatMap((first, at) =>
      fields.slice(at + 1).map((second) => [first, second]),
    );
    for (const refuse of [true, false]) {
      const pair = pairs.find(
        (breakdowns) =>
          provablyUnrelated(
            shown,
            context.relationships,
            new Map(context.dimensions),
            [metric],
            breakdowns,
          ) === refuse,
      );
      if (pair)
        cases.push({
          name: `${dataset}: ${metric} by ${pair.join(" and ")}`,
          dataset,
          metric,
          breakdowns: pair,
        });
    }
  }
  // The decision log's disconnected pairs: return and order-cost breakdowns
  // join no one model, beside pairs that do.
  for (const breakdowns of [
    [RETURNS, COSTS],
    [RETURNS, "fct_orders_base__orders.sales_channel"],
    [COSTS, DATE],
    [RETURNS, "fct_orders_base__order_lines.sales_channel"],
  ])
    cases.push({
      name: `ecommerce_profit: total_gross_profit_excl_vat by ${breakdowns.join(" and ")}`,
      dataset: "ecommerce_profit",
      metric: "total_gross_profit_excl_vat",
      breakdowns,
    });
});
afterAll(() => {
  fixture.close();
});

/** anfra's own answer: true when it refuses for want of a relationship. */
async function refusedByAnfra({ dataset, metric, breakdowns }: Case) {
  const dimensions = breakdowns.map((field, at) => `d${String(at)}: ${field}`);
  try {
    await fixture.engine.compile({
      dataset,
      aql: `explore { dimensions { ${dimensions.join(", ")} } measures { ${metric} } filters { ${DATE} | month() == @2026-08-01 } }`,
    });
    return false;
  } catch (error) {
    if (
      error instanceof AnfraError &&
      error.reason === "relationship_not_found"
    )
      return true;
    throw error;
  }
}

it("refuses exactly what the pinned anfra refuses for want of a relationship", async () => {
  const disagreements: string[] = [];
  const refused = new Set<string>();
  for (const each of cases) {
    const shown = definitions.get(each.dataset);
    const context = metadata.find(({ dataset }) => dataset === each.dataset);
    if (!shown || !context) throw new Error(`Missing ${each.dataset}`);
    const decided = provablyUnrelated(
      shown,
      context.relationships,
      new Map(context.dimensions),
      [each.metric],
      each.breakdowns,
    );
    const anfra = await refusedByAnfra(each);
    if (anfra)
      refused.add(`${each.dataset} by ${String(each.breakdowns.length)}`);
    if (decided !== anfra)
      disagreements.push(
        `${each.name}: api ${decided ? "refuses" : "sends"}, anfra ${anfra ? "refuses" : "answers"}`,
      );
  }
  expect(disagreements).toEqual([]);
  // Every pattern the warning oracle meets, and the decision log's pairs.
  expect([...refused]).toEqual(
    expect.arrayContaining([
      "ecommerce_customers by 1",
      "ecommerce_inventory by 1",
      "ecommerce_profit by 2",
    ]),
  );
  expect(cases.length).toBeLessThan(150);
}, 600_000);

it("leaves a refusal to anfra where a join the catalog leaves out is near", () => {
  const shown = definitions.get("ecommerce_inventory");
  const context = metadata.find(
    ({ dataset }) => dataset === "ecommerce_inventory",
  );
  if (!shown || !context) throw new Error("Missing ecommerce_inventory");
  const decide = (uncatalogued: string[][]) =>
    provablyUnrelated(
      shown,
      context.relationships,
      new Map(context.dimensions),
      ["latest_number_of_units_on_hand"],
      ["fct_orders_base__order_lines.sales_channel"],
      uncatalogued,
    );
  expect(decide([])).toBe(true);
  expect(decide([["fct_orders_base__order_lines", "rates"]])).toBe(false);
  // A dataset-defined dimension or an unread metric leaves it to anfra too.
  expect(
    provablyUnrelated(
      shown,
      context.relationships,
      new Map([["fct_orders_base__order_lines.sales_channel", true]]),
      ["latest_number_of_units_on_hand"],
      ["fct_orders_base__order_lines.sales_channel"],
    ),
  ).toBe(false);
  expect(
    provablyUnrelated(
      shown,
      context.relationships,
      new Map(context.dimensions),
      ["no_such_metric"],
      ["fct_orders_base__order_lines.sales_channel"],
    ),
  ).toBe(false);
});
