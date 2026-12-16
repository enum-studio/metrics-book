import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { PlannedQuery } from "./page-plan.js";
import { exportedSections, exportScoped } from "./page-read-export.js";

const scope: NonNullable<Principal["page_export"]> = {
  id: "00000000-0000-4000-8000-000000000001",
  catalog_datasets: ["sales", "finance"],
  query_datasets: ["sales"],
  row_scopes: {},
  alert_sources: {},
  record_sources: {},
  alert_rules: [],
  reference_date: "2026-11-30",
  format: "pdf",
  conditions: [
    { dataset: "sales", condition: "orders.ordered_at >= @date(2026-11-01)" },
    { dataset: "finance", condition: "ledger.booked_at >= @date(2026-11-01)" },
  ],
  filters: [{ field: "orders.country", operator: "is", values: ["DK"] }],
};
const query = (
  dataset: string,
  filters: NonNullable<PlannedQuery["input"]>["filters"],
): PlannedQuery => ({
  dataset,
  aql: "explore { measures { value: revenue } }",
  input: { filters, conditions: [], sorts: [], dateDrills: [] },
  priority: 0,
  parts: [{ block: "0.0", part: "value", priority: 0, column: null }],
});

it("runs an export's queries with its pinned periods added", () => {
  const { planned, outside } = exportScoped(scope, [
    query("sales", [
      { field: "orders.country", operator: "is", values: ["DK"] },
    ]),
  ]);
  expect(outside).toEqual([]);
  expect(planned[0]?.input?.conditions).toEqual([
    { expr: "orders.ordered_at >= @date(2026-11-01)" },
  ]);
});

it("refuses a query on a dataset the export may not query, before it runs", () => {
  const { planned, outside } = exportScoped(scope, [
    query("finance", [
      { field: "orders.country", operator: "is", values: ["DK"] },
    ]),
  ]);
  expect(planned).toEqual([]);
  expect(outside).toMatchObject([
    {
      block: "0.0",
      part: "value",
      error: { status: 403, code: "forbidden", value: "finance" },
    },
  ]);
});

it("refuses a query that drops or changes the export's own filters", () => {
  for (const filters of [
    [],
    [{ field: "orders.country", operator: "is", values: ["SE"] }],
    [{ field: "orders.country", operator: "is_not", values: ["DK"] }],
    // The very filter, but in a group a row need not match.
    [
      {
        or: [
          {
            filters: [
              { field: "orders.country", operator: "is", values: ["DK"] },
            ],
          },
        ],
      },
    ],
  ]) {
    const { planned, outside } = exportScoped(scope, [query("sales", filters)]);
    expect(planned).toEqual([]);
    expect(outside).toHaveLength(1);
  }
});

it("plans only the blocks the export's format draws, each in its place", () => {
  const page = {
    exports: ["pdf", "markdown"],
    sections: [
      {
        blocks: [
          { prose: { text: "a" } },
          { prose: { text: "b", exports: ["markdown"] } },
          { prose: { text: "c", exports: ["pdf"] } },
        ],
      },
    ],
  } as unknown as Parameters<typeof exportedSections>[0];
  expect(exportedSections(page, undefined)).toBe(page.sections);
  expect(exportedSections(page, "pdf")[0]?.blocks).toEqual([
    { prose: { text: "a" } },
    {},
    { prose: { text: "c", exports: ["pdf"] } },
  ]);
});
