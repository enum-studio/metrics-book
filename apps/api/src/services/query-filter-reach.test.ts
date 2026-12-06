import { afterAll, beforeAll, expect, it } from "vitest";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import {
  compiledReach,
  templateMetadata,
} from "../../test/warning-decisions.js";
import type { ShowDataset } from "../semantic/types.js";
import { filterReaches } from "./query.js";

// filterReaches decides from definitions and relationships what anfra decides
// by compiling. One case per construct it models compiles `field == null` and
// `field != null` on the pinned anfra, so a new pin that changes how anfra
// applies a filter fails here, by name, in a few dozen compiles. A construct
// it leaves undecided compiles too, to show what a definite answer would miss.
const ORDERS = "fct_orders_base__orders";
const CHANNEL = `${ORDERS}.sales_channel`;
const REASON = "fct_orders_base__returns.return_reason";
const DATE = "dim_ecommerce_high_level__dates.calendar_date";
const GROSS = "total_gross_profit_excl_vat";

type Case = {
  construct: string;
  dataset: string;
  field: string;
  /** A metric of the dataset, or an expression probed as a metric of its own. */
  metric?: string;
  probe?: string;
  /**
   * anfra's compiled answer for a construct filterReaches leaves undecided:
   * the reason it does, since the obvious reading would answer otherwise.
   */
  undecided?: boolean;
};
const cases: Case[] = [
  {
    construct: "a many-to-one path",
    dataset: "ecommerce_profit",
    metric: GROSS,
    field: CHANNEL,
  },
  {
    construct: "the one side to the many",
    dataset: "ecommerce_profit",
    metric: "total_return_costs_excl_vat",
    field: CHANNEL,
  },
  {
    construct: "the many side, one way, to the one",
    dataset: "ecommerce_profit",
    probe: `${ORDERS}.number_of_orders`,
    field: REASON,
  },
  {
    construct: "a two-way relationship",
    dataset: "ecommerce_profit",
    probe: `${ORDERS}.number_of_orders`,
    field: "fct_orders_base__order_lines.sales_channel",
  },
  {
    construct: "an inactive relationship",
    dataset: "ecommerce_customers",
    probe: "fct_orders_base__customer_months.number_of_active_customers",
    field: DATE,
  },
  {
    construct: "with_relationships",
    dataset: "ecommerce_customers",
    metric: "number_of_active_customers",
    field: DATE,
  },
  {
    construct: "of_all of the field",
    dataset: "ecommerce_profit",
    probe: `${GROSS} | of_all(${CHANNEL})`,
    field: CHANNEL,
  },
  {
    construct: "of_all of another field",
    dataset: "ecommerce_profit",
    probe: `${GROSS} | of_all(${CHANNEL})`,
    field: `${ORDERS}.customer_type`,
  },
  {
    construct: "of_all of the field's model",
    dataset: "ecommerce_profit",
    probe: `${GROSS} | of_all(${ORDERS})`,
    field: CHANNEL,
    undecided: false,
  },
  {
    construct: "of_all of a model the field reaches",
    dataset: "ecommerce_profit",
    probe: `${GROSS} | of_all(${ORDERS})`,
    field: DATE,
    undecided: false,
  },
  {
    construct: "of_all of a model other than the field's",
    dataset: "ecommerce_profit",
    probe: `${GROSS} | of_all(fct_orders_base__returns)`,
    field: CHANNEL,
    undecided: false,
  },
  {
    construct: "exclude_grains of a model the field reaches",
    dataset: "ecommerce_profit",
    probe: `${GROSS} | exclude_grains(${ORDERS})`,
    field: DATE,
    undecided: false,
  },
  {
    construct: "of_all with keep_filters",
    dataset: "ecommerce_profit",
    probe: `${GROSS} | of_all(${CHANNEL}, keep_filters: true)`,
    field: CHANNEL,
  },
  {
    construct: "exclude_grains",
    dataset: "ecommerce_profit",
    probe: `${GROSS} | exclude_grains(${CHANNEL})`,
    field: CHANNEL,
  },
  {
    construct: "a where condition on an unreached field",
    dataset: "ecommerce_profit",
    probe: `${ORDERS}.number_of_orders | where(${REASON} == 'size_too_small')`,
    field: REASON,
  },
  {
    construct: "a where condition on a reached field",
    dataset: "ecommerce_profit",
    probe: `${ORDERS}.number_of_orders | where(${CHANNEL} == 'web')`,
    field: `${ORDERS}.customer_type`,
  },
  {
    construct: "a dataset-defined dimension",
    dataset: "ecommerce_customers",
    metric: "cohort_retention_rate",
    field: "dim_ecommerce_high_level__dates.calendar_month_start_date",
  },
  {
    construct: "a nested metric that ignores the field",
    dataset: "ecommerce_profit",
    metric: "total_expected_contribution_before_marketing_excl_vat",
    field: REASON,
  },
  {
    construct: "a nested metric that the field reaches",
    dataset: "ecommerce_profit",
    metric: "total_expected_contribution_before_marketing_excl_vat",
    field: CHANNEL,
  },
];

let fixture: Awaited<ReturnType<typeof warmAnfraFixture>>;
const metadata = templateMetadata();
const definitions = new Map<string, ShowDataset>();
beforeAll(async () => {
  fixture = await warmAnfraFixture();
  for (const dataset of new Set(cases.map((each) => each.dataset))) {
    const { object } = await fixture.engine.show({ dataset });
    if (object.kind !== "dataset") throw new Error(`Missing ${dataset}`);
    definitions.set(dataset, object);
  }
});
afterAll(() => {
  fixture.close();
});

it.each(cases.map((each) => [each.construct, each] as const))(
  "decides %s as anfra's compile does",
  async (_, { dataset, field, metric, probe, undecided }) => {
    const shown = definitions.get(dataset);
    const context = metadata.find((each) => each.dataset === dataset);
    if (!shown || !context) throw new Error(`Missing ${dataset}`);
    const name = metric ?? "reach_probe";
    const definition: ShowDataset = probe
      ? {
          ...shown,
          metrics: [
            ...(shown.metrics ?? []),
            {
              fqn: name,
              name,
              role: "metric",
              type: "number",
              hidden: false,
              definition: probe,
            },
          ],
        }
      : shown;
    const decided = filterReaches(
      definition,
      context.relationships,
      new Map(context.dimensions),
      name,
      field,
    );
    const compiled = await compiledReach(
      fixture.engine,
      dataset,
      probe ? `${name}: ${probe}` : name,
      field,
    );
    if (undecided === undefined) {
      expect(decided).toBeDefined();
      expect(decided).toBe(compiled);
    } else {
      expect(decided).toBeUndefined();
      expect(compiled).toBe(undecided);
    }
  },
  120_000,
);
