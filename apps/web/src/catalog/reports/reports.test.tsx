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
import { treeQuery, type Tree } from "../../api/catalog";
import { ApiError } from "../../api/client";
import {
  definitionQuery,
  previewQuery,
  PreviewBusy,
  reportQuery,
  reportsQuery,
  type Report,
} from "../../reports/data";
import { routeTree } from "../../router";
import { brandQuery, parseBrand } from "../../shell/brand";
import { DEFAULT_LOOK } from "../../shell/brand-look.fixture";
import { chooseTheme } from "../../shell/theme";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("matchMedia", () => ({ matches: false }));
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const report = (path: string, overrides: Partial<Report> = {}): Report => ({
  path,
  label: path.split("/").at(-1)?.replace(".html", "") ?? path,
  order: null,
  endorsed: false,
  og_image: null,
  description: `${path} description`,
  folder: { path: "sales", label: "Sales", order: 1 },
  metrics: ["shop.total_sales"],
  datasets: ["shop"],
  audience: ["viewer", "finance_lead"],
  owner: "ana@example.test",
  link: "",
  answers: "",
  ...overrides,
});
const OPS = { path: "operations", label: "Operations", order: 2 };
const REPORTS: Report[] = [
  report("operations/returns.html", {
    label: "Returns",
    folder: OPS,
    answers: "What comes back, and why?",
    metrics: ["shop.return_rate"],
  }),
  report("sales/weekly.html", {
    label: "Weekly trading",
    order: 2,
    endorsed: true,
    answers: "How did last week sell?",
    metrics: ["shop.total_sales", "shop.order_count"],
  }),
  report("sales/daily.html", {
    label: "Daily flash",
    order: 1,
    answers: "What did we sell yesterday?",
    og_image: "https://metrics.example.test/brand/daily.png",
  }),
];
const TREE: Tree = {
  bridge: null,
  domains: [
    {
      name: null,
      metrics: [
        {
          dataset: "shop",
          name: "total_sales",
          label: "Total sales",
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

type State = "ready" | "loading" | "error" | "refused" | "missing";
const failure = (state: State) =>
  state === "refused"
    ? new ApiError(403, "forbidden", "You may not see reports")
    : state === "missing"
      ? new ApiError(404, "not_found", "Missing")
      : new ApiError(503, "unavailable", "Reports unavailable");

async function show(url: string, setup: (client: QueryClient) => void) {
  chooseTheme("light");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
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
  queryClient.setQueryData(treeQuery.queryKey, TREE);
  setup(queryClient);
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [url] }),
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
  return router;
}
function fail(client: QueryClient, queryKey: readonly unknown[], error: Error) {
  client
    .getQueryCache()
    .build(client, { queryKey: [...queryKey] })
    .setState({ status: "error", error });
}

function showList(search = "", state: State = "ready", data = REPORTS) {
  return show(`/catalog/reports${search}`, (client) => {
    if (state === "ready") {
      client.setQueryData(reportsQuery.queryKey, data);
      for (const each of data)
        fail(
          client,
          previewQuery(each.path, "light").queryKey,
          new PreviewBusy(1000),
        );
    } else if (state !== "loading")
      fail(client, reportsQuery.queryKey, failure(state));
  });
}
const main = () => document.querySelector("main")?.textContent ?? "";
const cards = () =>
  [...document.querySelectorAll("[data-report]")].map((card) =>
    card.getAttribute("data-report"),
  );

it.each(["loading", "error", "refused"] as const)(
  "shows the list's %s state",
  async (state) => {
    await showList("", state);
    expect(main()).toContain(
      state === "loading"
        ? "Loading reports"
        : state === "refused"
          ? "This is not available to you"
          : "Reports unavailable",
    );
    expect(document.querySelector("[data-report]")).toBeNull();
  },
);
it("shows the empty state when there is no report to open", async () => {
  await showList("", "ready", []);
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "No reports yet",
  );
});
it("groups reports by folder in the folders' order, each card with what it answers, metrics, owner and Endorsed", async () => {
  await showList();
  expect(
    [...document.querySelectorAll("[data-folder]")].map((folder) =>
      folder.getAttribute("data-folder"),
    ),
  ).toEqual(["sales", "operations"]);
  expect(
    document.querySelector('[data-folder="sales"] code')?.textContent,
  ).toBe("semantic/apps/sales/");
  expect(cards()).toEqual([
    "sales/daily.html",
    "sales/weekly.html",
    "operations/returns.html",
  ]);
  const weekly = document.querySelector('[data-report="sales/weekly.html"]');
  expect(weekly?.textContent).toContain("Endorsed");
  expect(weekly?.textContent).toContain("How did last week sell?");
  expect(weekly?.textContent).toContain("2 metrics");
  expect(weekly?.textContent).toContain("ana@example.test");
  expect(weekly?.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/reports/sales/weekly.html",
  );
  expect(
    document.querySelector('[data-report="sales/daily.html"]')?.textContent,
  ).not.toContain("Endorsed");
  expect(main()).toContain("3 reports in 2 folders");
  expect(main()).not.toMatch(/schedule|channel|send/iu);
});
it("shows a report's own image on this origin, and a placeholder while the renderer is busy", async () => {
  await showList();
  expect(
    document
      .querySelector('[data-report="sales/daily.html"] [data-preview] img')
      ?.getAttribute("src"),
  ).toBe("https://metrics.example.test/brand/daily.png");
  const weekly = document.querySelector(
    '[data-report="sales/weekly.html"] [data-preview]',
  );
  expect(weekly?.querySelector("[data-preview-placeholder]")).not.toBeNull();
  expect(weekly?.querySelector("canvas")?.hidden).toBe(true);
});
it("searches the question, the metrics and the file path from the URL", async () => {
  await showList("?q=yesterday");
  expect(cards()).toEqual(["sales/daily.html"]);
  act(() => root?.unmount());
  await showList("?q=return_rate");
  expect(cards()).toEqual(["operations/returns.html"]);
  act(() => root?.unmount());
  await showList("?q=sales%2Fweekly");
  expect(cards()).toEqual(["sales/weekly.html"]);
  expect(main()).toContain("1 report in 1 folder");
  act(() => root?.unmount());
  await showList("?q=nothing");
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "No report matches",
  );
});
it("keeps the search in the URL as a person types", async () => {
  const router = await showList();
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  );
  if (!input) throw new Error("Missing search");
  await act(async () => {
    // React reads a typed value through the prototype's setter, not the instance's.
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, "returns");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await router.load();
  });
  expect(router.state.location.search).toEqual({ q: "returns" });
  expect(cards()).toEqual(["operations/returns.html"]);
});
it("switches between All and Endorsed through the URL", async () => {
  const router = await showList();
  const choice = (label: string) => {
    const found = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Which reports"] button',
      ),
    ].find((button) => button.textContent.startsWith(label));
    if (!found) throw new Error(`Missing ${label}`);
    return found;
  };
  expect(choice("All").getAttribute("aria-pressed")).toBe("true");
  expect(choice("Endorsed").textContent).toBe("Endorsed1");
  await act(async () => {
    choice("Endorsed").click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ only: "endorsed" });
  expect(cards()).toEqual(["sales/weekly.html"]);
  expect(choice("Endorsed").getAttribute("aria-pressed")).toBe("true");
  await act(async () => {
    choice("All").click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({});
  expect(cards()).toHaveLength(3);
});
it("says so when no report is endorsed", async () => {
  await showList("?only=endorsed", "ready", [REPORTS[0] as Report]);
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "No report is endorsed yet",
  );
});

const WEEKLY = REPORTS[1] as Report;
function showReport(tab = "", state: State = "ready", data: Report = WEEKLY) {
  return show(`/catalog/reports/${data.path}${tab}`, (client) => {
    if (state === "ready") {
      client.setQueryData(reportQuery(data.path).queryKey, data);
      client.setQueryData(definitionQuery(data.path).queryKey, {
        html: '<h1>Weekly</h1>\n<script type="module">app.query()</script>',
        path: data.path,
        brand: DEFAULT_NUMBER_BRAND,
      });
      client.setQueryData(
        ["reports", data.path, "datasets", data.datasets],
        {},
      );
    } else if (state !== "loading")
      fail(client, reportQuery(data.path).queryKey, failure(state));
  });
}
const tabLink = (text: string) => {
  const found = [
    ...document.querySelectorAll<HTMLAnchorElement>(
      'nav[aria-label="Report views"] a',
    ),
  ].find((link) => link.textContent === text);
  if (!found) throw new Error(`Missing tab ${text}`);
  return found;
};

it.each(["loading", "error", "refused", "missing"] as const)(
  "shows the report's %s state",
  async (state) => {
    await showReport("", state);
    expect(main()).toContain(
      state === "loading"
        ? "Loading the report"
        : state === "refused"
          ? "This is not available to you"
          : state === "missing"
            ? "Report not found"
            : "Reports unavailable",
    );
    expect(document.querySelector("iframe")).toBeNull();
  },
);
it("heads a report with Endorsed, who may open it, its owner and a full-screen link, then runs it in its frame", async () => {
  await showReport();
  const facts = document.querySelector('[aria-label="About this report"]');
  expect(facts?.textContent).toContain("Endorsed");
  expect(facts?.textContent).toContain("Open to Viewer, Finance lead");
  expect(facts?.textContent).toContain("Owner ana@example.test");
  const full = [...document.querySelectorAll("a")].find(
    (link) => link.textContent === "Open full screen",
  );
  expect(full?.getAttribute("href")).toBe("/reports/sales/weekly.html");
  expect(tabLink("Report").getAttribute("aria-current")).toBe("page");
  const view = document.querySelector(".report-view");
  expect(view?.textContent).toContain("semantic/apps/sales/weekly.html");
  expect(view?.textContent).toContain("Runs with your access");
  expect(view?.querySelector("iframe")?.getAttribute("src")).toBe(
    "/report-frame",
  );
  expect(main()).not.toMatch(/schedule|send|edit/iu);
});
it("lists what a report reads, with each metric's dataset", async () => {
  const router = await showReport();
  await act(async () => {
    tabLink("What it reads").click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ tab: "reads" });
  expect(document.querySelector("iframe")).toBeNull();
  const table = document.querySelector(
    'table[aria-label="Metrics it asks for"]',
  );
  const rows = [...(table?.querySelectorAll("tbody tr") ?? [])];
  expect(rows.map((row) => row.querySelector("a")?.textContent)).toEqual([
    "Total sales",
    "Order count",
  ]);
  expect(
    rows[0]?.querySelector('a[href="/catalog/datasets/shop"]')?.textContent,
  ).toBe("Shop");
});
it("says so when a report names no metric", async () => {
  await showReport("?tab=reads", "ready", { ...WEEKLY, metrics: [] });
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "No metrics named",
  );
});
it("shows the definition read only, with owner, audience and the command that shows it", async () => {
  await showReport("?tab=definition");
  expect(tabLink("Definition").getAttribute("aria-current")).toBe("page");
  expect(tabLink("Report").getAttribute("aria-current")).toBeNull();
  expect(
    document.querySelector(
      '[aria-label="Source of semantic/apps/sales/weekly.html"]',
    )?.textContent,
  ).toContain('<script type="module">app.query()</script>');
  expect(document.querySelectorAll(".source-line")).toHaveLength(2);
  expect(main()).toContain("mb reports show sales/weekly.html");
  expect(main()).toContain("ana@example.test");
  expect(main()).toContain("Viewer, Finance lead");
  expect(
    document.querySelector(
      ".report-definition textarea, .report-definition input, .report-definition button[type=submit]",
    ),
  ).toBeNull();
});
it("treats an unknown tab as the report", async () => {
  await showReport("?tab=schedule");
  expect(tabLink("Report").getAttribute("aria-current")).toBe("page");
});
