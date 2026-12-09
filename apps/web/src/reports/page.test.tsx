// @vitest-environment-options {"url":"https://metrics.example.test"}
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { type Tree, treeQuery } from "../api/catalog";
import { ApiError } from "../api/client";
import { routeTree } from "../router";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { chooseTheme } from "../shell/theme";
import {
  reportsQuery,
  reportQuery,
  definitionQuery,
  reportImage,
  previewQuery,
  PreviewBusy,
  type Report,
} from "./data";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});
async function show(path = "/reports", data?: Report[], error?: ApiError) {
  chooseTheme("light");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  queryClient.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Sample",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  const key =
    path.startsWith("/reports?") || path === "/reports"
      ? reportsQuery.queryKey
      : reportQuery("missing.html").queryKey;
  if (data) {
    queryClient.setQueryData(key, data);
    for (const report of data)
      queryClient
        .getQueryCache()
        .build(queryClient, {
          queryKey: previewQuery(report.path, "light").queryKey,
        })
        .setState({ status: "error", error: new PreviewBusy(1000) });
  }
  if (error)
    queryClient
      .getQueryCache()
      .build(queryClient, { queryKey: key })
      .setState({ status: "error", error });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
}
it("shows a report loading state", async () => {
  await show("/reports/missing.html");
  await vi.waitFor(() => {
    expect(
      document.querySelector("main > section [data-loading]")?.textContent,
    ).toBe("Loading the report");
  });
});
it("treats a hidden report like a missing one", async () => {
  await show(
    "/reports/missing.html",
    undefined,
    new ApiError(404, "not_found", "Missing"),
  );
  await vi.waitFor(() => {
    expect(document.querySelector("h1")?.textContent).toBe("Report not found");
  });
});
it("rejects non-HTTPS and remote report images", () => {
  for (const image of [
    null,
    "javascript:alert(1)",
    "data:image/png,test",
    "http://localhost/a.png",
    "https://tracker.example/a.png",
  ])
    expect(reportImage(image)).toBeUndefined();
});

it("accepts an HTTPS image on the page's origin", () => {
  expect(reportImage("https://metrics.example.test/brand/report.png")).toBe(
    "https://metrics.example.test/brand/report.png",
  );
});
const report = (
  label: string,
  order: number | null,
  endorsed = false,
  og_image: string | null = null,
): Report => ({
  path: `products/${label}.html`,
  label,
  order,
  endorsed,
  og_image,
  description: `${label} description`,
  folder: { path: "products", label: "Products", order: 2 },
  metrics: ["sales.total"],
  datasets: ["sales"],
  audience: ["viewer"],
  owner: "sample@example.test",
  link: "",
  link_target: { kind: "report", key: { path: `products/${label}.html` } },
  answers: "",
});
const withAudience = (label: string, audience: string[]): Report => ({
  ...report(label, 1),
  audience,
});
async function showReport(data: Report) {
  const path = data.path;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  queryClient.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Sample",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  const catalog: Tree = {
    bridge: null,
    domains: [
      {
        name: "sales",
        metrics: [
          { dataset: "sales", name: "total", label: "Total sales", tier: null },
          {
            dataset: "sales",
            name: "unrelated",
            label: "Unrelated",
            tier: null,
          },
        ],
      },
    ],
    datasets: [],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
  };
  queryClient.setQueryData(treeQuery.queryKey, catalog);
  queryClient.setQueryData(reportQuery(path).queryKey, data);
  queryClient.setQueryData(definitionQuery(path).queryKey, {
    html: "<p>x</p>",
    path,
    brand: DEFAULT_NUMBER_BRAND,
  });
  queryClient.setQueryData(["reports", path, "datasets", data.datasets], {});
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [`/reports/${path}`] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
}
it("shows the audience, owner, file and metrics above the report frame, not in a popover", async () => {
  await showReport(withAudience("Alpha", ["viewer", "finance_lead"]));
  const facts = document.querySelector('[aria-label="About this report"]');
  const frame = document.querySelector("iframe");
  expect(facts?.textContent).toContain("Viewer, Finance lead");
  expect(facts?.textContent).toContain("sample@example.test");
  expect(facts?.textContent).toContain("semantic/apps/products/Alpha.html");
  expect(facts?.closest("[popover]")).toBeNull();
  expect(
    [...(facts?.querySelectorAll("dd [title]") ?? [])].map((each) =>
      each.getAttribute("title"),
    ),
  ).toEqual(["viewer", "finance_lead"]);
  const metric = facts?.querySelector('a[href="/catalog/metrics/sales/total"]');
  expect(metric).not.toBeNull();
  expect(
    (metric?.compareDocumentPosition(frame as Node) ?? 0) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(frame).not.toBeNull();
  expect(
    (facts?.compareDocumentPosition(frame as Node) ?? 0) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});
it("shows no audience fact on a report page that has none", async () => {
  await showReport(withAudience("Alpha", []));
  const facts = document.querySelector('[aria-label="About this report"]');
  expect(facts?.textContent).toContain("sample@example.test");
  expect(facts?.textContent).not.toContain("Audience");
});

it("starts an alert draft from a visible metric named in the report", async () => {
  await showReport({
    ...report("Alpha", 1),
    metrics: ["sales.total", "sales.hidden"],
  });
  const trigger = document.querySelector<HTMLButtonElement>(
    "[data-metric-alert-action] button",
  );
  expect(trigger?.textContent).toContain("Set up alert");
  act(() => trigger?.click());
  const choices = document.querySelector(
    '[aria-label="Metrics in this report"]',
  );
  const links = [...(choices?.querySelectorAll("a") ?? [])];
  expect(links).toHaveLength(1);
  expect(links[0]?.textContent).toContain("Total sales");
  expect(links[0]?.getAttribute("href")).toBe(
    "/settings/alerts?metric=sales.total#draft-alert",
  );
});
