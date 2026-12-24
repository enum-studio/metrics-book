import {
  statementLines,
  statementWithheld,
} from "@metrics-book/charts/profit-and-loss";
import type { QueryClient } from "@tanstack/react-query";
import { statementQuery } from "./blocks/profit-and-loss/data";
import { tableQuery } from "./blocks/table/data";
import type { Page, Shell } from "./data";
import { pageFilters } from "./filters";

/*
 * A table with a column withheld from its reader and a statement with a line of
 * it withheld, each a whole page wide and a third of one, drawn by the blocks
 * themselves on made-up numbers. There are more months, columns and rows than fit,
 * so the head and the first column hold still over what scrolls.
 * filter-chips.fixture.tsx puts them on its page for `?page=tables`.
 */
const TODAY = new Date().toISOString().slice(0, 10);
const VIEWER = "person:viewer";
const ref = (metric: string) => ({ metric, dataset: "shop" });
const METRICS = [
  ...["net_sales", "supplier_cost", "orders", "returned_amount"],
  ...["average_order_value", "discounts", "shipping_income", "visits"],
];
const TABLE = { rows: "shop.name", columns: METRICS.map(ref), totals: true };
const STATEMENT = {
  lines: [
    { section: "Sales" },
    { metric: ref("net_sales"), base: true },
    // A long name leaves the words beside it the least room.
    {
      metric: ref("supplier_cost"),
      sign: -1,
      label: "Cost of goods from suppliers, with freight and customs duties",
    },
    {
      label: "Fulfilment",
      sign: -1,
      lines: [{ metric: ref("order_costs") }, { metric: ref("return_costs") }],
    },
    { metric: ref("profit"), total: true },
  ],
};
const NAMES = [
  ...["Sales", "Net sales", STATEMENT.lines[2]?.label ?? "", "Fulfilment"],
  ...["Order costs", "Return costs", "Profit"],
];
const PLACED = ["full", "third"].map((width) => ({
  table: { ...TABLE, width, class: ["headline"] },
  statement: { ...STATEMENT, width, class: ["headline"] },
}));

export function sealedTables(shell: Shell) {
  const filters = pageFilters(
    shell.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  return {
    page: {
      sections: [
        {
          title: "By shop",
          class: ["summary-panel"],
          blocks: PLACED.flatMap(({ table, statement }) => [
            { table },
            { profit_and_loss: statement },
          ]),
        },
      ],
    } as unknown as Pick<Page, "sections">,
    seed: (client: QueryClient) => {
      const rows = Array.from({ length: 30 }, (_, index) => ({
        "shop.name": `Shop on the long road to town number ${String(index + 1)}`,
        ...Object.fromEntries(
          METRICS.filter((name) => name !== "supplier_cost").map((name) => [
            name,
            1_234_567.5 - index * 1_000,
          ]),
        ),
      }));
      const lines = statementLines(STATEMENT);
      const values = lines.map(({ ref }) =>
        ref === null || ["supplier_cost", "return_costs"].includes(ref.metric)
          ? null
          : 1_234_567,
      );
      const steps = Array.from(
        { length: 12 },
        (_, month) => `2025-${String(month + 1).padStart(2, "0")}-01`,
      );
      for (const { table, statement } of PLACED) {
        client.setQueryData(
          tableQuery(table, filters, null, undefined, VIEWER, undefined)
            .queryKey,
          {
            rows,
            key: "shop.name",
            dataset: "shop",
            totals: rows[0] ?? {},
            withheld: [
              {
                dataset: "shop",
                name: "supplier_cost",
                error: {
                  status: 403,
                  code: "masked_field_use",
                  message: "Masked.",
                  value: "supplier_terms",
                },
              },
            ],
            types: {},
            data: { columns: [], rows: [] },
            formats: Object.fromEntries(METRICS.map((name) => [name, "#,##0"])),
            csv: "/api/v1/query-results/result.csv",
            capped: false,
          },
        );
        client.setQueryData(
          statementQuery(statement, filters, null, undefined, VIEWER, undefined)
            .queryKey,
          {
            lines: lines.map((line, index) => ({
              ...line,
              name: NAMES[index] ?? "",
              format: line.ref === null ? null : "[$€]#,##0",
              lowerIsBetter: false,
            })),
            grain: "month",
            steps,
            current: values,
            comparison: values,
            cells: values.map((value) => steps.map(() => value)),
            withheld: [...statementWithheld(lines, new Set([2, 5]))],
          },
        );
      }
    },
  };
}
