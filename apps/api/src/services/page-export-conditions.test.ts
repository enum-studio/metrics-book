import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { exportDatasets, exportScopedInput } from "./page-export-conditions.js";
import { exportScoped } from "./page-read-export.js";

const scope: NonNullable<Principal["page_export"]> = {
  id: "00000000-0000-4000-8000-000000000001",
  catalog_datasets: ["sales", "finance"],
  query_datasets: ["sales"],
  row_scopes: {},
  alert_sources: { margin_drop: "margins" },
  record_sources: { order_note: ["orders", "sales"] },
  attachment_sources: { annotation: { "sales.revenue": ["notes"] } },
  alert_rules: [],
  reference_date: "2026-11-30",
  format: "pdf",
  conditions: [
    { dataset: "sales", condition: "orders.ordered_at >= @date(2026-11-01)" },
    { dataset: "finance", condition: "ledger.booked_at >= @date(2026-11-01)" },
  ],
  filters: [{ field: "orders.country", operator: "is", values: ["DK"] }],
};
const principal: Principal = {
  kind: "person",
  id: "exporter",
  client_id: null,
  via: "api",
  roles: ["viewer"],
  attributes: {},
  page_export: scope,
};

it("adds the export's pinned periods for the dataset to every query input", () => {
  expect(exportScopedInput(principal, "sales", undefined)).toEqual({
    filters: [],
    conditions: [{ expr: "orders.ordered_at >= @date(2026-11-01)" }],
    sorts: [],
    dateDrills: [],
  });
  expect(
    exportScopedInput(principal, "sales", {
      filters: [],
      conditions: [{ expr: "true" }],
      sorts: [],
      dateDrills: [],
    })?.conditions,
  ).toEqual([
    { expr: "true" },
    { expr: "orders.ordered_at >= @date(2026-11-01)" },
  ]);
  // The page read already carries them: the query service adds none twice.
  const planned = exportScoped(scope, [
    {
      dataset: "sales",
      aql: "explore { measures { value: revenue } }",
      input: {
        filters: [{ field: "orders.country", operator: "is", values: ["DK"] }],
        conditions: [],
        sorts: [],
        dateDrills: [],
      },
      priority: 0,
      parts: [{ block: "0.0", part: "value", priority: 0, column: null }],
    },
  ]).planned[0]?.input;
  expect(exportScopedInput(principal, "sales", planned)).toEqual(planned);
  expect(
    exportScopedInput(
      { ...principal, page_export: undefined },
      "sales",
      undefined,
    ),
  ).toBeUndefined();
});

it("lists the export's query, record, alert and attachment datasets", () => {
  expect([...exportDatasets(scope)].sort()).toEqual([
    "margins",
    "notes",
    "orders",
    "sales",
  ]);
});
