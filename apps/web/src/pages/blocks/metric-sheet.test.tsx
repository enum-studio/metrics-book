import { DEFAULT_NUMBER_BRAND, formatValue } from "@metrics-book/charts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { ApiError } from "../../api/client";
import { treeQuery, type Tree } from "../../api/catalog";
import { metricQuery, type Metric } from "../../catalog/metric/queries";
import { brandQuery, parseBrand } from "../../shell/brand";
import { DEFAULT_LOOK } from "../../shell/brand-look.fixture";
import { pagesSearch } from "../../url-state";
import { againstWords } from "../../shell/status-chip";
import { pageFilters } from "../filters";
import { tileQuery } from "./data";
import { MetricCardContent } from "./metric-card/metric-card";
import { useDialogs } from "../../shell/dialog-test";
import { MetricSheetHost, useMetricSheetSearch } from "./metric-sheet";
import { EquationContent } from "./equation/equation";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
useDialogs();
const FILTERS = pageFilters(
  [],
  {},
  { today: "2026-11-25", through: "2026-11-25", weekStarts: "monday" },
);
const stamp = { git_sha: "abc", synced_at: "2026-11-24T00:00:00Z" };
const tree: Tree = {
  bridge: null,
  domains: [
    {
      name: "sales",
      metrics: ["sales", "orders"].map((name) => ({
        name,
        label: name === "sales" ? "Sales" : "Orders",
        dataset: "shop",
        tier: null,
      })),
    },
  ],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: stamp,
};
const moves = [
  {
    metric: "orders",
    dataset: "shop",
    label: "Orders",
    importance: "high" as const,
    direction: "same way" as const,
    reason: "more orders bring more sales",
  },
];
const sales = {
  id: "metric:shop.sales",
  name: "sales",
  label: "Sales",
  dataset: "shop",
  definition: "Money taken, **before** refunds.",
  question: "To follow demand.",
  formula: "[[orders]] times the basket.",
  aql: null,
  format: "0",
  tags: ["tier:driver", "importance:high", "owner:commercial"],
  who_may_see: "Everyone who can read the shop dataset",
  documentation: {
    Decision: "The shop lives on it.",
    "Left out": "VAT, shipping.",
  },
  moves_with: moves,
  where_it_sits: {
    parent: null,
    siblings: [],
    children: [{ metric: "orders", dataset: "shop", sign: 1 as const }],
  },
} as unknown as Metric;
const orders = {
  ...sales,
  id: "metric:shop.orders",
  name: "orders",
  label: "Orders",
  definition: "Orders placed.",
  documentation: {},
  moves_with: [],
} as unknown as Metric;

/** A metric whose formula is arithmetic over metric links, so the sheet draws it. */
const revenue = {
  ...sales,
  id: "metric:shop.revenue",
  name: "revenue",
  label: "Revenue",
  formula: "[[orders]] times [[basket]]",
} as unknown as Metric;

const treed = {
  ...sales,
  id: "metric:shop.treed",
  name: "treed",
  label: "Treed",
  tree_edges: [
    {
      operator: "sum",
      children: [
        {
          visible: true,
          dataset: "shop",
          metric: "orders",
          label: "Orders",
          sign: 1,
          date: null,
        },
      ],
    },
  ],
} as unknown as Metric;

/** A metric whose definition names something the reader may not see. */
const masked = {
  ...sales,
  id: "metric:shop.masked",
  name: "masked",
  label: "Masked",
  formula: null,
  aql: null,
  definition_hidden: true,
} as unknown as Metric;

let strict = false;
let shown = FILTERS;
let root: Root;
let client: QueryClient;
afterEach(() => {
  act(() => {
    root.unmount();
  });
  client.clear();
  document.body.replaceChildren();
  strict = false;
  shown = FILTERS;
});

function Guide() {
  const { current, change } = useMetricSheetSearch();
  return (
    <MetricSheetHost
      current={current}
      change={change}
      filters={shown}
      filtered
      parameter={null}
    >
      <main>
        <MetricCardContent
          metric={sales}
          tree={tree}
          dataset="shop"
          show={6}
          owners={null}
        />
        <EquationContent metric={sales} tree={tree} dataset="shop" />
        <button type="button" id="outside">
          Outside
        </button>
      </main>
    </MetricSheetHost>
  );
}

async function open(
  entry = "/guide",
  prepare: (client: QueryClient) => void = () => undefined,
) {
  client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  client.setQueryData(treeQuery.queryKey, tree);
  client.setQueryData(metricQuery("shop", "sales").queryKey, sales);
  client.setQueryData(metricQuery("shop", "orders").queryKey, orders);
  client.setQueryData(metricQuery("shop", "revenue").queryKey, revenue);
  client.setQueryData(metricQuery("shop", "treed").queryKey, treed);
  client.setQueryData(metricQuery("shop", "masked").queryKey, masked);
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  for (const [metric, value, comparison] of [
    ["sales", 1200, 1000],
    ["orders", 30, 40],
  ] as const)
    client.setQueryData(
      [...tileQuery({ dataset: "shop", metric }, shown, null, false).queryKey],
      {
        label: metric,
        format: "0",
        direction: "higher",
        value,
        comparison,
        spark: [],
      },
    );
  prepare(client);
  const rootRoute = createRootRoute();
  const guide = createRoute({
    getParentRoute: () => rootRoute,
    path: "guide",
    validateSearch: pagesSearch,
    component: Guide,
  });
  const metricPage = createRoute({
    getParentRoute: () => rootRoute,
    path: "catalog/metrics/$dataset/$metric",
    component: () => <p>The metric page</p>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([guide, metricPage]),
    history: createMemoryHistory({ initialEntries: [entry] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    const app = (
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    );
    root.render(strict ? <StrictMode>{app}</StrictMode> : app);
    await router.load();
  });
  return router;
}
const sheet = () => document.querySelector<HTMLElement>("[data-side-sheet]");
const moveLink = () =>
  document.querySelector<HTMLAnchorElement>("[data-moves-with] a");
const click = (element: Element, init: MouseEventInit = {}) =>
  act(async () => {
    element.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ...init }),
    );
    await Promise.resolve();
  });

it("opens from a metric card link, sets ?metric= and fills the sheet in order", async () => {
  const router = await open();
  expect(sheet()).toBeNull();
  await click(moveLink() ?? document.body);
  expect(router.state.location.search).toEqual({ metric: "shop.orders" });
  // The Markdown renderer loads on demand (#345): wait for it to draw.
  await expect.poll(() => sheet()?.querySelector("[data-loading]")).toBeNull();
  const body = sheet();
  expect(body?.getAttribute("aria-label")).toBe("Orders");
  expect(body?.textContent).toContain("Orders placed.");
  expect(body?.querySelector("[data-sheet-value]")?.textContent).toContain(
    "30",
  );
  expect(body?.textContent).toContain("View full page");
  expect(
    body?.querySelector('a[href="/catalog/metrics/shop/orders"]'),
  ).not.toBeNull();
});

it("ends a late metric's change on its own day, as the figure it was opened from does", async () => {
  shown = pageFilters(
    [{ name: "period", kind: "period", default: "month_to_date" }],
    {},
    {
      today: "2026-11-25",
      through: "2026-11-24",
      late: { "shop.orders": "2026-11-20" },
      weekStarts: "monday",
    },
  );
  await open("/guide?metric=shop.orders");
  const value = () => sheet()?.querySelector("[data-sheet-value]")?.textContent;
  expect(value()).toContain("20 Nov");
  expect(value()).not.toContain("24 Nov");
});

it("holds the written sections in the page's order", async () => {
  await open("/guide?metric=shop.sales");
  const labels = [
    ...(sheet()?.querySelectorAll("section[aria-label]") ?? []),
  ].map((section) => section.getAttribute("aria-label"));
  // Watch out, Use instead, Split it by and Also called are unwritten.
  expect(labels).toEqual([
    "Formula",
    "The question it answers",
    "What it helps decide",
    "Left out",
    "When it moves, look at",
    "Who may see it",
    "Business owner",
  ]);
  // The Markdown renderer loads on demand (#345): wait for it to draw.
  await expect.poll(() => sheet()?.querySelector("[data-loading]")).toBeNull();
  const text = (name: string) =>
    sheet()?.querySelector(`section[aria-label="${name}"]`)?.textContent;
  expect(text("Formula")).toContain("the basket");
  expect(text("The question it answers")).toContain("To follow demand.");
  expect(text("What it helps decide")).toContain("The shop lives on it.");
  expect(text("Left out")).toContain("VAT, shipping.");
  expect(text("When it moves, look at")).toContain("More orders bring");
  expect(sheet()?.textContent).not.toContain("Not written yet");
  expect(text("Who may see it")).toContain("Everyone who can read");
});

it("draws an arithmetic formula as a typeset formula, and prose as text", async () => {
  await open("/guide?metric=shop.revenue");
  const formula = sheet()?.querySelector('section[aria-label="Formula"]');
  expect(formula?.querySelector('[data-formula="typeset"]')).not.toBeNull();
  expect(formula?.textContent).toContain("Orders");
  act(() => {
    root.unmount();
  });
  document.body.replaceChildren();
  client.clear();
  await open("/guide?metric=shop.sales");
  expect(
    sheet()?.querySelector('section[aria-label="Formula"] [data-formula]'),
  ).toBeNull();
});

it("draws the tree's formula as the page does, with the written explanation under it", async () => {
  await open("/guide?metric=shop.treed");
  const formula = sheet()?.querySelector('section[aria-label="Formula"]');
  expect(
    formula?.querySelector('[aria-label="Formula from the tree"]')?.textContent,
  ).toBe("Treed = Orders");
  expect(formula?.textContent).toContain("times the basket");
});

it("says the formula is not visible when the definition names something the reader may not see", async () => {
  await open("/guide?metric=shop.masked");
  const formula = sheet()?.querySelector('section[aria-label="Formula"]');
  expect(formula?.textContent).toContain("Not visible to you");
  expect(formula?.querySelector("[data-formula]")).toBeNull();
});

it("names the period under the value and formats it as a tile does", async () => {
  await open("/guide?metric=shop.sales");
  const body = sheet();
  expect(body?.querySelector("[data-sheet-value] strong")?.textContent).toBe(
    formatValue(
      1200,
      "0",
      parseBrand({
        name: "Acme",
        paths: {},
        ...DEFAULT_NUMBER_BRAND,
        ...DEFAULT_LOOK,
      }),
    ),
  );
  expect(body?.querySelector("[data-guide-period]")?.textContent).toMatch(
    /Nov 2026|against/,
  );
});

it("shows a status value as its tile does, with its change in muted words of its level", async () => {
  await open("/guide?metric=shop.sales", (client) => {
    client.setQueryData(
      [
        ...tileQuery({ dataset: "shop", metric: "sales" }, FILTERS, null, false)
          .queryKey,
      ],
      {
        label: "sales",
        format:
          '[>=2][status:worse]"At risk";[>=1][status:warning]"Watch";[status:better]"Healthy"',
        direction: "higher",
        value: 2,
        comparison: 2,
        spark: [],
      },
    );
  });
  const value = sheet()?.querySelector("[data-sheet-value]");
  const chip = value?.querySelector("strong [data-status]");
  expect(chip?.getAttribute("data-status")).toBe("worse");
  expect(chip?.textContent).toBe("At risk");
  expect(value?.querySelector("strong")?.getAttribute("data-headline")).toBe(
    "dot",
  );
  const change = value?.querySelector("[data-sheet-status-change]");
  expect(change?.textContent).toBe(
    `Same level as ${againstWords(FILTERS.compare)}`,
  );
  expect(change?.className).toBe("text-meta text-ink-secondary");
  expect(value?.querySelector("[data-verdict]")).toBeNull();
});

it("keeps a numeric status's figure in the sheet and adds the words, muted", async () => {
  await open("/guide?metric=shop.sales", (client) => {
    client.setQueryData(
      [
        ...tileQuery({ dataset: "shop", metric: "sales" }, FILTERS, null, false)
          .queryKey,
      ],
      {
        label: "sales",
        format: "[<0][status:worse]0.0%;[status:better]0.0%",
        direction: "higher",
        value: -0.01,
        comparison: 0.04,
        spark: [],
      },
    );
  });
  const value = sheet()?.querySelector("[data-sheet-value]");
  expect(value?.querySelector("strong")?.textContent).toBe("-1.0%");
  expect(
    value?.querySelector("strong [data-status]")?.hasAttribute("data-figure"),
  ).toBe(true);
  const change = value?.querySelector("[data-sheet-status-change]");
  expect(change?.textContent).toBe(
    `↓ 5.0% · 2 levels worse than ${againstWords(FILTERS.compare)}`,
  );
  // Two parts: the figure stays whole and the words after it wrap.
  expect(
    [...(change?.querySelectorAll(":scope > span") ?? [])].map(
      (part) => part.textContent,
    ),
  ).toEqual(["↓ 5.0%", `2 levels worse than ${againstWords(FILTERS.compare)}`]);
  expect(change?.className).toBe("text-meta text-ink-secondary");
});

it.each([
  [0.0049, "€0.00", "flat"],
  [-0.0049, "€0.00", "flat"],
  [0.0051, "↑ €0.01 better", "better"],
  [-0.0051, "↓ €0.01 worse", "worse"],
])(
  "shows an amount change of %s with no comparison percent as neutral when it rounds to zero",
  async (value, text, said) => {
    await open("/guide?metric=shop.sales", (client) => {
      client.setQueryData(
        [
          ...tileQuery(
            { dataset: "shop", metric: "sales" },
            FILTERS,
            null,
            false,
          ).queryKey,
        ],
        {
          label: "sales",
          format: "[$€]#,##0.00",
          direction: "higher",
          value,
          comparison: 0,
          spark: [],
        },
      );
    });
    const change = sheet()?.querySelector("[data-sheet-value] [data-verdict]");
    expect(change?.textContent).toBe(text);
    expect(change?.getAttribute("data-verdict")).toBe(said);
  },
);

it("gives a sheet value without a status no kit value class", async () => {
  await open("/guide?metric=shop.sales", (client) => {
    client.setQueryData(
      [
        ...tileQuery({ dataset: "shop", metric: "sales" }, FILTERS, null, false)
          .queryKey,
      ],
      {
        label: "sales",
        format: "#,##0",
        direction: "higher",
        value: 2,
        comparison: 1,
        spark: [],
      },
    );
  });
  const value = sheet()?.querySelector("[data-sheet-value] strong");
  expect(value?.classList.contains("mb-kpi-value")).toBe(false);
});

it.each([403, 404])(
  "says Not visible to you in place of the value, not a fault, when the value answers %i",
  async (status) => {
    await open("/guide?metric=shop.sales", (made) => {
      made
        .getQueryCache()
        .build(made, {
          queryKey: tileQuery(
            { dataset: "shop", metric: "sales" },
            FILTERS,
            null,
            false,
          ).queryKey,
        })
        .setState({
          status: "error",
          error: new ApiError(status, "forbidden", "No"),
          errorUpdateCount: 1,
          errorUpdatedAt: Date.now(),
        });
    });
    const value = sheet()?.querySelector("[data-not-visible]");
    expect(value?.textContent).toBe("Not visible to you");
    expect(sheet()?.textContent).not.toContain("Could not");
  },
);

it.each([403, 404])(
  "says a metric the reader may not see is not visible, not a fault (%i)",
  async (status) => {
    await open("/guide?metric=shop.secret", (made) => {
      made
        .getQueryCache()
        .build(made, { queryKey: metricQuery("shop", "secret").queryKey })
        .setState({
          status: "error",
          error: new ApiError(status, "not_found", "No such metric"),
          errorUpdateCount: 1,
          errorUpdatedAt: Date.now(),
        });
    });
    expect(sheet()?.textContent).toContain("Not visible to you");
    expect(sheet()?.textContent).toContain("does not exist, or you do not");
    expect(sheet()?.textContent).not.toContain("Something went wrong");
  },
);

it("opens on a deep link and swaps the metric from a link inside it", async () => {
  const router = await open("/guide?metric=shop.sales");
  const before = sheet();
  expect(sheet()?.getAttribute("aria-label")).toBe("Sales");
  const inner = sheet()?.querySelector<HTMLAnchorElement>(
    "[data-moves-with] a",
  );
  expect(inner?.textContent).toBe("Orders");
  await click(inner ?? document.body);
  expect(router.state.location.search).toEqual({ metric: "shop.orders" });
  expect(document.querySelectorAll("[data-side-sheet]")).toHaveLength(1);
  expect(sheet()).toBe(before);
  expect(sheet()?.getAttribute("aria-label")).toBe("Orders");
});

it("closes on Escape and returns focus to the link that opened it", async () => {
  const router = await open();
  const opener = moveLink();
  opener?.focus();
  await click(opener ?? document.body);
  expect(sheet()).not.toBeNull();
  expect(document.activeElement).toBe(sheet());
  await act(async () => {
    sheet()?.dispatchEvent(new Event("cancel", { cancelable: true }));
    await Promise.resolve();
  });
  expect(sheet()).toBeNull();
  expect(router.state.location.search).toEqual({});
  expect(document.activeElement).toBe(opener);
});

it("returns focus to the opener on close under StrictMode", async () => {
  strict = true;
  await open();
  const opener = moveLink();
  opener?.focus();
  await click(opener ?? document.body);
  expect(sheet()).not.toBeNull();
  await act(async () => {
    sheet()?.dispatchEvent(new Event("cancel", { cancelable: true }));
    await Promise.resolve();
  });
  expect(sheet()).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("lands on the page's main content when the element that had focus is gone", async () => {
  await open("/guide?metric=shop.sales");
  await click(sheet()?.querySelector('[aria-label="Close"]') ?? document.body);
  expect(sheet()).toBeNull();
  expect(document.activeElement).toBe(document.querySelector("main"));
});

it("closes from its Close button and from the scrim", async () => {
  await open("/guide?metric=shop.sales");
  await click(sheet()?.querySelector('[aria-label="Close"]') ?? document.body);
  expect(sheet()).toBeNull();
  await open("/guide?metric=shop.sales");
  await click(sheet() ?? document.body);
  expect(sheet()).toBeNull();
});

it.each([
  { metaKey: true },
  { ctrlKey: true },
  { shiftKey: true },
  { altKey: true },
  { button: 1 },
])("leaves a click with %o to the browser", async (init) => {
  const router = await open();
  const link = moveLink();
  const seen = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    link?.dispatchEvent(seen);
    await Promise.resolve();
  });
  expect(seen.defaultPrevented).toBe(false);
  expect(sheet()).toBeNull();
  expect(router.state.location.search).toEqual({});
  expect(link?.getAttribute("href")).toBe("/catalog/metrics/shop/orders");
});

it("keeps the page's other search, pushes on open, replaces on swap and close", async () => {
  const router = await open("/guide?region=north");
  const entries = router.history.length;
  await click(moveLink() ?? document.body);
  expect(router.state.location.search).toEqual({
    region: "north",
    metric: "shop.orders",
  });
  expect(router.history.length).toBe(entries + 1);
  await act(async () => {
    router.history.replace("/guide?region=north&metric=shop.sales");
    await router.load();
  });
  const inner = sheet()?.querySelector<HTMLAnchorElement>(
    "[data-moves-with] a",
  );
  await click(inner ?? document.body);
  expect(router.state.location.search).toEqual({
    region: "north",
    metric: "shop.orders",
  });
  expect(router.history.length).toBe(entries + 1);
  await click(sheet()?.querySelector('[aria-label="Close"]') ?? document.body);
  expect(router.state.location.search).toEqual({ region: "north" });
  expect(router.history.length).toBe(entries + 1);
  await act(async () => {
    router.history.back();
    await Promise.resolve();
  });
  expect(router.state.location.search).toEqual({ region: "north" });
  expect(sheet()).toBeNull();
});

it("opens from an equation card", async () => {
  const router = await open();
  const card = document.querySelector<HTMLAnchorElement>("[data-equation] a");
  await click(card ?? document.body);
  expect(router.state.location.search).toEqual({ metric: "shop.orders" });
});

it("copies the key from its footer", async () => {
  const written: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text: string) => {
        written.push(text);
        return Promise.resolve();
      },
    },
  });
  await open("/guide?metric=shop.sales");
  const copy = [...(sheet()?.querySelectorAll("button") ?? [])].find((button) =>
    button.textContent.includes("Copy key"),
  );
  await click(copy ?? document.body);
  expect(written).toEqual(["shop.sales"]);
});

it("ignores cancel and close events that come from a dialog inside it", async () => {
  await open("/guide?metric=shop.sales");
  const inner = sheet()?.querySelector("h2") ?? document.body;
  await act(async () => {
    for (const type of ["cancel", "close"])
      inner.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(sheet()).not.toBeNull();
});

it.each([
  [10004.9, false, "flat"],
  [9995.1, false, "flat"],
  [10005.1, true, "better"],
  [9994.9, true, "worse"],
])(
  "gives the sheet a value of %s against 10,000 an arrow only when its change does not round to zero",
  async (value, arrow, said) => {
    await open("/guide?metric=shop.sales", (client) => {
      client.setQueryData(
        [
          ...tileQuery(
            { dataset: "shop", metric: "sales" },
            FILTERS,
            null,
            false,
          ).queryKey,
        ],
        {
          label: "sales",
          format: "#,##0",
          direction: "higher",
          value,
          comparison: 10000,
          spark: [],
        },
      );
    });
    const change = sheet()?.querySelector("[data-sheet-value] [data-verdict]");
    expect(change?.getAttribute("data-verdict")).toBe(said);
    expect(/[↑↓]/.test(change?.textContent ?? "")).toBe(arrow);
  },
);
