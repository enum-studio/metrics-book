import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { meQuery } from "../../../api/account";
import { metricQuery } from "../../../catalog/values/queries";
import { brandQuery } from "../../../shell/brand";
import { sampleBrand } from "../../../shell/sample-look.fixture";
import { pageFilters } from "../../filters";
import {
  applyLine,
  BlockIdContext,
  pageReadQuery,
  PageReadContext,
  parseLine,
  startSnapshot,
} from "../../page-read";
import { PreviewIdentity } from "../../preview-context";
import Waterfall from "./index";
import "../../../styles.css";

const ref = (metric: string) => ({ dataset: "inventory", metric });
const steps = [
  ["units_received", "Received", 1920, 1775, 1],
  ["units_returned", "Returns", 326, 403, 1],
  ["units_assembled", "Assembled", 156, 115, 1],
  ["units_sold", "Sold", 1250, 1350, -1],
  ["units_transferred", "Store transfers", 480, 501, -1],
  ["units_donated", "Donated", 307, 242, -1],
  ["units_damaged", "Damaged", 97, 101, -1],
] as const;
const inputs = {
  count: ref("units_in_stock"),
  label: "units in stock",
  steps: steps.map(([name, label, , , sign]) => ({
    terms: [ref(name)],
    label,
    sign,
  })),
};
const filters = {
  ...pageFilters([], {}, { today: "2026-04-01", weekStarts: "monday" }),
  range: { start: "2026-03-01", end: "2026-03-31" },
  comparison: { start: "2025-03-01", end: "2025-03-31" },
};
const pdf = location.hash === "#pdf";
const viewer = pdf ? "preview:person" : "person:viewer";
const read = pageReadQuery("inventory/stock", {}, null, viewer);
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
client.setQueryDefaults(meQuery.queryKey, meQuery);
client.setQueryData(meQuery.queryKey, {
  kind: "person",
  id: "viewer",
  name: "Viewer",
  email: "viewer@example.com",
  may_admin: false,
  access_version: "v1",
  theme: "light",
});
client.setQueryData(brandQuery.queryKey, sampleBrand());
for (const [name, label] of [["units_in_stock", "Units in stock"], ...steps]) {
  client.setQueryData([...metricQuery(`inventory.${name}`).queryKey, viewer], {
    label,
    format: "#,##0",
  });
}
let snapshot = startSnapshot();
function add(part: string, value: number) {
  snapshot = applyLine(
    snapshot,
    parseLine(
      JSON.stringify({
        part,
        block: "0.0",
        answer: {
          result_id: "test-result",
          next_cursor: null,
          total_rows: 1,
          has_more: false,
          columns: [{ name: "value", semantic_type: "number" }],
          result: { fields: ["value"], records: [[value]] },
        },
      }),
    ),
  );
}
for (const p of ["current", "comparison"] as const) {
  add(`waterfall:${p}:opening`, p === "current" ? 18420 : 17495);
  add(`waterfall:${p}:closing`, p === "current" ? 18675 : 17582);
  steps.forEach(([, , now, prior], index) => {
    add(`waterfall:${p}:${String(index)}:0`, p === "current" ? now : prior);
  });
}
client.setQueryData(
  read.queryKey,
  applyLine(snapshot, parseLine(JSON.stringify({ done: true, queries: 18 }))),
);
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <QueryClientProvider client={client}>
      <PreviewIdentity value={pdf ? "person" : undefined}>
        <PageReadContext value={read}>
          <BlockIdContext value="0.0">
            <main
              data-pdf={pdf ? "" : undefined}
              className="mx-auto max-w-6xl p-4"
            >
              <Waterfall
                inputs={inputs}
                filters={filters}
                parameter={null}
                width="full"
                theme="light"
              />
            </main>
          </BlockIdContext>
        </PageReadContext>
      </PreviewIdentity>
    </QueryClientProvider>,
  );
