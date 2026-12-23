import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AnfraFixture,
  startAnfraFixtureWithSemantics,
} from "../../test/anfra-fixture.js";
import { compiledReach } from "../../test/warning-decisions.js";
import type { ShowDataset } from "../semantic/types.js";
import type { UncataloguedJoinState } from "./catalog-shapes.js";
import type { JoinState } from "./dataset-joins.js";
import { filterReaches } from "./query.js";

// How a metric switches its joins, each way compiled on the pinned anfra. The
// template switches one join in one metric, so this dataset has its own: a day
// for orders, one for returns that is off, and a range join, which the catalog
// job leaves out. Where a filter could pass the range join, only undecided or
// anfra's own answer will do.
const ORDERS = "fct_orders_base__orders";
const LINES = "fct_orders_base__order_lines";
const RETURNS = "fct_orders_base__returns";
const DATES = "dim_ecommerce_high_level__dates";
const DAY = `${DATES}.is_within_order_history`;
const CHANNEL = `${ORDERS}.sales_channel`;
const REASON = `${RETURNS}.return_reason`;

const joined = (
  [from, fromField]: [string, string],
  [to, toField]: [string, string],
  active: boolean,
  direction: JoinState["direction"],
): JoinState => ({
  from: { model: from, field: fromField },
  to: { model: to, field: toField },
  cardinality: "many_to_one",
  active,
  direction,
});
const relationships = [
  joined([LINES, "order_id"], [ORDERS, "order_id"], true, "two_way"),
  joined([RETURNS, "order_line_id"], [LINES, "order_line_id"], true, "one_way"),
  joined(
    [ORDERS, "order_created_date"],
    [DATES, "calendar_date"],
    true,
    "one_way",
  ),
  joined(
    [RETURNS, "return_requested_date"],
    [DATES, "calendar_date"],
    false,
    "one_way",
  ),
];
const aml = ({ from, to }: JoinState) =>
  `${from.model}.${from.field} > ${to.model}.${to.field}`;
const [LINE_ORDER = "", , ORDER_DAY = "", RETURN_DAY = ""] =
  relationships.map(aml);
const states: UncataloguedJoinState[] = [
  { name: "open_on", models: [ORDERS, DATES], active: false },
];
const DATASET = `Relationship open_on {
  type: 'many_to_many'
  from: r(${ORDERS}.order_id)
  to: r(${DATES}.calendar_date)
  match: @aql ${ORDERS}.order_created_date <= ${DATES}.calendar_date ;;
}
Dataset switched_joins {
  label: 'Switched joins'
  data_source_name: 'serve'
  models: [${[ORDERS, LINES, RETURNS, DATES].join(", ")}]
  relationships: [
    ${relationships
      .map(
        (each) =>
          `relationship(${aml(each)}, ${String(each.active)}, '${each.direction}')`,
      )
      .join(",\n    ")},
    relationship(open_on, false)
  ]
}
`;

let anfra: AnfraFixture;
let shown: ShowDataset;
beforeAll(async () => {
  anfra = await startAnfraFixtureWithSemantics((root) => {
    mkdirSync(join(root, "datasets"), { recursive: true });
    writeFileSync(
      join(root, "datasets", "switched_joins.dataset.aml"),
      DATASET,
    );
  });
  const { object } = await anfra.engine.show({ dataset: "switched_joins" });
  if (object.kind !== "dataset") throw new Error("Missing switched_joins");
  shown = object;
}, 300_000);
afterAll(() => {
  anfra.close();
});

const N_ORDERS = `count(${ORDERS}.order_id)`;
const N_RETURNS = `count(${RETURNS}.return_id)`;
const by = (...entries: string[]) =>
  `with_relationships(${entries.map((each) => `relationship(${each})`).join(", ")})`;
const DAY_OFF = by(`${ORDER_DAY}, false`);

type Case = [name: string, metric: string, field: string, reaches: boolean];
const decided: Case[] = [
  ["no switch", N_ORDERS, DAY, true],
  ["a join switched off", `${N_ORDERS} | ${DAY_OFF}`, DAY, false],
  [
    "the function form",
    `with_relationships(${N_ORDERS}, relationship(${ORDER_DAY}, false))`,
    DAY,
    false,
  ],
  [
    "the inner of two, off",
    `(${N_ORDERS} | ${DAY_OFF}) | ${by(`${ORDER_DAY}, true`)}`,
    DAY,
    false,
  ],
  [
    "the inner of two, on",
    `(${N_ORDERS} | ${by(`${ORDER_DAY}, true`)}) | ${DAY_OFF}`,
    DAY,
    true,
  ],
  [
    "the first of two pipes",
    `${N_ORDERS} | ${DAY_OFF} | ${by(`${ORDER_DAY}, true`)}`,
    DAY,
    false,
  ],
  [
    "two conditions side by side",
    `count(${DATES}.calendar_date) | where(${DAY} == true, ${CHANNEL} == 'web')`,
    CHANNEL,
    false,
  ],
  [
    "both sides of a sum",
    `${N_RETURNS} + ${N_ORDERS} | ${DAY_OFF}`,
    DAY,
    false,
  ],
  ["one side of a sum", `(${N_ORDERS} | ${DAY_OFF}) + ${N_ORDERS}`, DAY, true],
  [
    "another day, one way",
    `${N_RETURNS} | ${by(`${ORDER_DAY}, false`, `${RETURN_DAY}, true, 'one_way'`)}`,
    DAY,
    true,
  ],
  [
    "no direction, the dataset's two ways",
    `${N_ORDERS} | ${by(`${LINE_ORDER}, true`)}`,
    `${LINES}.sales_channel`,
    true,
  ],
  [
    "one way in place of two",
    `${N_ORDERS} | ${by(`${LINE_ORDER}, true, 'one_way'`)}`,
    `${LINES}.sales_channel`,
    false,
  ],
  [
    "a range join by its name, off",
    `${N_ORDERS} | ${by(`${ORDER_DAY}, false`, "'open_on', false")}`,
    DAY,
    false,
  ],
  [
    "a range join on, which leads elsewhere",
    `${N_ORDERS} | ${by("'open_on', true")}`,
    REASON,
    false,
  ],
  [
    "a list of days, its join off",
    `unique(${DATES}.calendar_date) | select(c: ${N_ORDERS}) | sum(c) | ${DAY_OFF}`,
    CHANNEL,
    true,
  ],
];
it.each(decided)(
  "decides %s as anfra's compile does",
  async (_, metric, field, reaches) => {
    expect(rule(metric, field)).toBe(reaches);
    expect(await compiled(metric, field)).toBe(reaches);
  },
  120_000,
);

const undecided: Case[] = [
  // The pipe applies to the returns alone, so the orders keep their day.
  // anfra lists the days with such an order first, so the filter counts.
  [
    "a condition over two models",
    `count(${DATES}.calendar_date) | where(${DAY} == true and ${CHANNEL} == 'web')`,
    CHANNEL,
    true,
  ],
  [
    "a switch after conditions in brackets",
    `case(when: (${N_ORDERS} > 1) and (${N_RETURNS} > 1) | ${DAY_OFF}, then: 1, else: 0)`,
    DAY,
    true,
  ],
  [
    "a switch after conditions in brackets",
    `case(when: (${N_ORDERS} > 1) and (${N_RETURNS} > 1) | ${DAY_OFF}, then: 1, else: 0)`,
    DAY,
    true,
  ],
  [
    "a switch after a comparison",
    `case(when: ${N_ORDERS} > ${N_RETURNS} | ${DAY_OFF}, then: 1, else: 0)`,
    DAY,
    true,
  ],
  [
    "a filter past a range join",
    `${N_ORDERS} | ${by(`${ORDER_DAY}, false`, "'open_on', true")}`,
    DAY,
    true,
  ],
  [
    "one join switched twice in a call",
    `${N_ORDERS} | ${by(`${ORDER_DAY}, false`, `${ORDER_DAY}, true`)}`,
    DAY,
    false,
  ],
];
it.each(undecided)(
  "leaves %s undecided",
  async (_, metric, field, reaches) => {
    expect(rule(metric, field)).toBeUndefined();
    expect(await compiled(metric, field)).toBe(reaches);
  },
  120_000,
);

function rule(metric: string, field: string) {
  return filterReaches(
    {
      ...shown,
      metrics: [
        {
          fqn: "probe",
          name: "probe",
          role: "metric",
          type: "number",
          hidden: false,
          definition: metric,
        },
      ],
    },
    relationships,
    // Hidden in the model, so anfra does not show it and the catalog names it.
    new Map([[DAY, null]]),
    "probe",
    field,
    states,
  );
}
function compiled(metric: string, field: string) {
  return compiledReach(
    anfra.engine,
    "switched_joins",
    `probe: ${metric}`,
    field,
  );
}
