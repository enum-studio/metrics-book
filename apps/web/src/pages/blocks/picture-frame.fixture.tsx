import { QueryClient } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../../api/catalog";
import { metricQuery } from "../../catalog/values/queries";
import { brandQuery } from "../../shell/brand";
import { sampleBrand } from "../../shell/sample-look.fixture";
import { pageQuery, type Page } from "../data";
import { PagePreview } from "../preview-page";
import { previewRoot } from "../preview-root";
import { STANDARD_LAYOUT } from "../test-layouts";
import "../../styles.css";

/*
 * One block's picture as the renderer draws it, on a page of the address's
 * kind at its width; or, with `format=pptx` or `pdf`, a page with a chart as
 * the renderer draws it for that file. Only picture-width-browser.test.ts
 * serves it.
 */
const search = new URLSearchParams(location.search);
const format = search.get("format");
const file = format === "pptx" || format === "pdf" ? format : undefined;
const trend = {
  metrics: ["net_sales", "orders"].map((metric) => ({
    dataset: "shop",
    metric,
  })),
  grain: "month",
  annotations: false,
};
const described = Object.fromEntries(
  Object.entries({ net_sales: "Net sales", orders: "Orders" }).map(
    ([metric, label]) => [
      `shop.${metric}`,
      {
        label,
        format: "#,##0",
        tags: [],
        values: { date: "orders.ordered_at" },
      },
    ],
  ),
);
const page: Page = {
  days: { today: "2026-11-24", through: "2026-11-23" },
  path: "guides/areas",
  title: "Areas",
  family: null,
  subtitle: "",
  kind: search.get("kind") === "guide" ? "guide" : "dashboard",
  layout_definition: STANDARD_LAYOUT,
  filters: [],
  parameter: null,
  sections: [
    { title: "The areas", blocks: [file ? { trend } : { areas: {} }] },
  ],
  exports: ["png", "pptx", "pdf"],
  csv: true,
  reference_date: "2026-11-24",
  metric_descriptors: { viewer: "person:viewer", items: described },
};
// A picture reads nothing. A chart reads its figures, which the test answers.
const client = new QueryClient({
  defaultOptions: {
    queries: {
      enabled: file !== undefined,
      retry: false,
      staleTime: Number.POSITIVE_INFINITY,
    },
  },
});
client.setQueryData(pageQuery(page.path, "renderer").queryKey, page);
client.setQueryData(brandQuery.queryKey, sampleBrand());
client.setQueryData(treeQuery.queryKey, {
  bridge: null,
  domains: [],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
});
for (const [name, each] of Object.entries(described))
  client.setQueryData([...metricQuery(name).queryKey, "preview:person"], {
    ...each,
    name,
  });
// The preview's own read of the page finds all it asks for above.
client.setQueryDefaults(["preview"], { enabled: true });
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  previewRoot(client, () => (
    <PagePreview
      client={client}
      parameters={{
        path: page.path,
        theme: "light",
        filters: {},
        ...(file
          ? { exportFormat: file }
          : {
              exportFormat: "png",
              block: "0.0",
              width: Number(search.get("width")),
            }),
      }}
    />
  )).element,
);
