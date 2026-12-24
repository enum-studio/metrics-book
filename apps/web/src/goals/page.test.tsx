import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import GoalsPage, { GoalsContent } from "./page";
import { goalsSearch, periods, type GoalsSearch, type Goals } from "./data";
import { SHELL } from "../pages/test-open";
import { ANSWER, GOAL } from "./fixture";

// A named type: semgrep cannot parse typeof import() as a type argument.
type Client = typeof import("../api/client");
vi.mock("../api/client", async (importOriginal) => {
  const original = await importOriginal<Client>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      // The goals name metrics; the catalog's list explains them.
      fetch: (request) =>
        request.url.endsWith("/api/v1/catalog/tree")
          ? Promise.resolve(Response.json({ domains: [] }))
          : // The project's day comes with the shell.
            request.url.endsWith("/api/v1/shell")
            ? Promise.resolve(Response.json(SHELL))
            : fetch(request),
    }),
  };
});

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let host: HTMLDivElement;
let client: QueryClient;
const brand = { locale: "en-GB", currency: "EUR" };
function media(wide = true) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: wide,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}
async function mount(node: ReactNode, seed?: (client: QueryClient) => void) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(client);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    await Promise.resolve();
    root?.render(
      <QueryClientProvider client={client}>{node}</QueryClientProvider>,
    );
  });
}
/** The content links with the router's typed Link, so it renders inside one. */
async function content(
  search: GoalsSearch = {},
  change = vi.fn(),
  answer: Goals = ANSWER,
) {
  const rootRoute = createRootRoute({
    component: () => (
      <GoalsContent
        answer={answer}
        search={search}
        change={change}
        brand={brand}
      />
    ),
  });
  const metric = createRoute({
    getParentRoute: () => rootRoute,
    path: "catalog/metrics/$dataset/$metric",
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([metric]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await mount(<RouterProvider router={router} />);
  await act(async () => {
    await router.load();
  });
}
async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find(
    (button) =>
      button.textContent === label ||
      button.getAttribute("aria-label") === label,
  );
  if (!button) throw new Error(`Missing button ${label}`);
  await act(async () => {
    await Promise.resolve();
    button.click();
  });
}
afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
    root?.unmount();
  });
  host.remove();
  client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("renders the tree at its depth with each kind's target source and metric destination", async () => {
  media();
  await content();
  expect(host.querySelectorAll("[role='row'][data-depth='1']")).toHaveLength(2);
  expect(host.textContent).toContain("Budget to date");
  expect(host.textContent).toContain("Last year +10% to date");
  expect(host.textContent).toContain("At least 0.02");
  expect(host.textContent).toContain("Level goal");
  // The footnote names the plan file; the target line does not repeat it.
  expect(host.textContent).not.toContain("Level in goals/2026.yml");
  expect(host.textContent).toContain("No landing for a level goal");
  // The bar is sized in percent of its own width, never a stretched viewBox,
  // so the fill keeps the track's height and round ends.
  const bars = [...host.querySelectorAll("svg.goal-bar")];
  expect(bars.length).toBeGreaterThan(0);
  for (const bar of bars) {
    expect(bar.getAttribute("viewBox")).toBeNull();
    expect(bar.getAttribute("preserveAspectRatio")).toBeNull();
    const [ground, fill] = bar.querySelectorAll("rect");
    expect(ground?.getAttribute("width")).toBe("100%");
    expect(fill?.getAttribute("width")).toMatch(/%$/u);
    expect(fill?.getAttribute("height")).toBe(ground?.getAttribute("height"));
    expect(fill?.getAttribute("rx")).toBe(ground?.getAttribute("rx"));
  }
  expect(host.querySelector("a.goal-name")?.getAttribute("href")).toBe(
    "/catalog/metrics/sales/total_net_sales_excl_vat",
  );
  expect(host.querySelector("[aria-live='polite']")?.textContent).toContain(
    "3 goals · 1 on track · 1 at risk · 1 off track",
  );
  expect(host.textContent).toContain(
    "2 goals are left out because you cannot read their metrics. Numbers above are not affected.",
  );
  expect(
    host.querySelector("svg[role='img']")?.getAttribute("aria-label"),
  ).toContain("80% of the period's target");
});

it("requests the entered dimension when a split opens and never spreads a budget to another dimension", async () => {
  media();
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((request: Request) => {
      urls.push(request.url);
      const dimension = new URL(request.url).searchParams
        .get("split")
        ?.endsWith(":channel")
        ? "channel"
        : "country";
      return Promise.resolve(
        Response.json({
          ...ANSWER,
          splits: [
            {
              metric: GOAL.metric.key,
              dimension,
              field: `orders.${dimension}`,
              budgeted: dimension === "country",
              rows: [
                {
                  value: dimension === "country" ? "Denmark" : "paid_search",
                  so_far: "80",
                  target_to_date: "90",
                  full_target: "100",
                  pace: "0.888889",
                  gap: "-10",
                  landing: "88.88889",
                  last_year: "70",
                  status: "off_track",
                },
              ],
            },
          ],
        }),
      );
    }),
  );
  await content();
  await click("Show Net sales breakdown");
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Denmark");
  });
  expect(urls[0]).toContain(
    `split=${encodeURIComponent(`${GOAL.metric.key}:country`)}`,
  );
  expect(host.querySelector("[aria-expanded='true']")).not.toBeNull();
  expect(
    host.querySelector("[aria-label='Split Net sales by']"),
  ).not.toBeNull();
  expect(host.textContent).toContain("100% of the group budget");
  expect(host.textContent).toContain("89% of budget to date");
  await click("Channel");
  await vi.waitFor(() => {
    expect(host.textContent).toContain("No budget at this level");
  });
  expect(host.textContent).toContain("100% of the group so far");
  expect(urls.at(-1)).toContain(
    encodeURIComponent(`${GOAL.metric.key}:channel`),
  );
});

it("hides Map below 1024 and renders the list even with view=map", async () => {
  media(false);
  await content({ view: "map" });
  expect(host.querySelector("[aria-label=View]")).toBeNull();
  expect(host.querySelector(".goal-map")).toBeNull();
  expect(host.querySelectorAll(".goal-row")).toHaveLength(3);
});

it("shows the map on desktop and preserves plan, period and view choices", async () => {
  media();
  const change = vi.fn();
  await content({ view: "map" }, change);
  expect(host.querySelectorAll(".goal-map-card")).toHaveLength(3);
  expect(
    host.querySelector("[aria-label=Plan] [aria-pressed=true]")?.textContent,
  ).toBe("Company");
  await click("Company");
  expect(change).toHaveBeenLastCalledWith({ plan: "company" });
  await click("This year");
  expect(change).toHaveBeenLastCalledWith({
    period: String(new Date().getUTCFullYear()),
  });
  await click("List");
  expect(change).toHaveBeenLastCalledWith({ view: "list" });
});

it("uses UTC dates for the period switch", async () => {
  media();
  await content();
  expect(periods("2027-01-01").map((period) => period.key)).toEqual([
    "2027-01",
    "2027-Q1",
    "2027",
  ]);
});

async function page(initial = "/goals") {
  media();
  const rootRoute = createRootRoute({ component: Outlet });
  const shell = createRoute({
    getParentRoute: () => rootRoute,
    id: "shell",
    component: Outlet,
  });
  const wide = createRoute({
    getParentRoute: () => shell,
    id: "wide",
    component: Outlet,
  });
  const goals = createRoute({
    getParentRoute: () => wide,
    path: "goals",
    validateSearch: goalsSearch,
    component: GoalsPage,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      shell.addChildren([wide.addChildren([goals])]),
    ]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  });
  await mount(<RouterProvider router={router} />, (queryClient) => {
    queryClient.setQueryData(
      brandQuery.queryKey,
      parseBrand({ ...DEFAULT_LOOK, name: "Test", paths: {}, ...brand }),
    );
  });
  await act(async () => {
    await router.load();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return router;
}

it("names the plan file and mb check when no plan is available", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json(
          { error: "not_found", message: "Missing" },
          { status: 404 },
        ),
      ),
    ),
  );
  await page();
  expect(host.textContent).toContain(
    `goals/${String(new Date().getUTCFullYear())}.yml`,
  );
  expect(host.textContent).toContain("mb check");
  expect(host.querySelector("[data-empty-state]")).not.toBeNull();
});

it("selects the returned plan key ahead of the requested plan or caller's team", async () => {
  media();
  await content({ plan: "company" }, vi.fn(), {
    ...ANSWER,
    plan: { ...ANSWER.plan, key: "marketing" },
  });
  expect(
    host.querySelector("[aria-label=Plan] [aria-pressed=true]")?.textContent,
  ).toBe("Marketing");
});

it("uses each metric's supplied number format for values and level targets", async () => {
  media();
  await content({}, vi.fn(), {
    ...ANSWER,
    tree: [
      {
        ...GOAL,
        metric: { ...GOAL.metric, format: "[$£]#,##0.00" },
        children: [
          {
            ...GOAL,
            metric: {
              ...GOAL.metric,
              key: "sales.margin",
              name: "margin",
              label: "Margin",
              unit: "rate",
              format: "0.00%",
            },
            target: { kind: "level", level: "0.0215", change: null },
            so_far: "0.02125",
            split: null,
          },
        ],
      },
    ],
  });
  expect(host.querySelector(".goal-so")?.textContent).toBe("£80.00");
  expect(host.textContent).toContain("At least 2.15%");
  expect(host.querySelectorAll(".goal-so")[1]?.textContent).toBe("2.13%");
});

it("shows a separate guardrail list, lower-is-better level and singular left-out count", async () => {
  media();
  await content({}, vi.fn(), {
    ...ANSWER,
    left_out: 1,
    guardrails: [
      {
        ...GOAL,
        metric: {
          ...GOAL.metric,
          key: "sales.return_rate",
          name: "return_rate",
          label: "Return rate",
          unit: "rate",
          direction: "lower_is_better",
        },
        target: { kind: "level", level: "0.2", change: null },
        status: null,
        split: null,
      },
    ],
  });
  const guardrails = host.querySelector("section[aria-label=Guardrails]");
  expect(guardrails?.textContent).toContain("At most 0.2");
  expect(guardrails?.querySelector(".goal-status")).toBeNull();
  expect(host.textContent).toContain(
    "1 goal is left out because you cannot read its metric",
  );
});

it.each([403, 500])("shows the API's %s failure state", async (status) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json(
          { error: "goals.failed", message: "Goals cannot be read" },
          { status },
        ),
      ),
    ),
  );
  await page();
  expect(host.querySelector("[role=alert]")?.textContent).toContain(
    "Goals cannot be read",
  );
  expect(host.querySelector("[data-refusal]") !== null).toBe(status === 403);
});

it("keeps period, view and plan in the route's URL", async () => {
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((request: Request) => {
      requests.push(request.url);
      return Promise.resolve(
        Response.json({ ...ANSWER, plan: { ...ANSWER.plan, key: "company" } }),
      );
    }),
  );
  const router = await page("/goals?period=2026-Q4&view=list&plan=company");
  await click("Map");
  await act(async () => {
    await router.load();
  });
  expect(router.state.location.search).toEqual({
    period: "2026-Q4",
    view: "map",
    plan: "company",
  });
  expect(requests[0]).toContain("period=2026-Q4");
  expect(requests[0]).toContain("plan=company");
});

it("exposes the list as a table with named columns, row headers and cells", async () => {
  media();
  await content();
  const table = host.querySelector("[role='table'][aria-label='The tree']");
  expect(table).not.toBeNull();
  expect(
    [...(table?.querySelectorAll("[role='columnheader']") ?? [])].map(
      (cell) => cell.textContent,
    ),
  ).toEqual([
    "Goal",
    "So far",
    "Target to date",
    "Progress",
    "Landing",
    "Last year",
    "Status",
  ]);
  expect(
    table?.querySelectorAll("[role='row'] > [role='rowheader']"),
  ).toHaveLength(3);
  const cells = [...(table?.querySelectorAll(".goal-row [role='cell']") ?? [])];
  expect(cells.length).toBeGreaterThan(0);
  // A cell's aria-label would replace its value in the spoken name.
  expect(cells.filter((cell) => cell.hasAttribute("aria-label"))).toEqual([]);
  expect(cells[0]?.textContent).toBeTruthy();
  // The table is named once: the section around it carries no second name.
  expect(host.querySelectorAll("[aria-label='The tree']")).toHaveLength(1);
});

it("labels the target cell with its source below desktop and hides the separate sub line there", async () => {
  media();
  await content();
  const target = host.querySelector(".goal-target");
  expect(target?.getAttribute("data-label")).toBe(
    target?.querySelector("small")?.textContent,
  );
  expect(target?.getAttribute("data-label")).not.toBe("Target to date");
});

it("lists Company first, then team plans by key", async () => {
  media();
  const plan = (key: string) => ({
    key,
    title: key,
    root: GOAL.metric.key,
    yours: false,
  });
  await content({}, vi.fn(), {
    ...ANSWER,
    plans: [plan("sales"), plan("company"), plan("marketing")],
  });
  expect(
    [...host.querySelectorAll("[aria-label=Plan] button")].map(
      (b) => b.textContent,
    ),
  ).toEqual(["Company", "Marketing", "Sales"]);
});

it("labels team plans with the team name and counts the split in its foot", async () => {
  media();
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          ...ANSWER,
          splits: [
            {
              metric: GOAL.metric.key,
              dimension: "country",
              budgeted: true,
              rows: [
                {
                  value: "Denmark",
                  so_far: "80",
                  target_to_date: "90",
                  full_target: "100",
                  pace: "0.888889",
                  landing: "88.88889",
                  last_year: "70",
                  status: "off_track",
                },
              ],
            },
          ],
        }),
      ),
    ),
  );
  await content();
  const plan = host.querySelector("[aria-label=Plan]");
  expect(
    [...(plan?.querySelectorAll("button") ?? [])].map((b) => b.textContent),
  ).toEqual(["Company", "Marketing"]);
  await click("Show Net sales breakdown");
  await vi.waitFor(() => {
    expect(host.textContent).toContain("The 1 country budget adds up");
    expect(host.textContent).not.toContain("budgets add up");
  });
});

it("names an unknown plan and links to the default plan", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json(
          {
            error: "goals.plan_unavailable",
            message: "No goal plan is available for that year and plan.",
          },
          { status: 404 },
        ),
      ),
    ),
  );
  await page("/goals?plan=nope");
  expect(host.textContent).toContain("Unknown plan");
  expect(host.querySelector("a[href^='/goals']")).not.toBeNull();
  expect(host.textContent).not.toContain("No goal plan yet");
});

const HIDDEN: Goals["tree"][number] = {
  ...GOAL,
  unavailable: true,
  so_far: null,
  target_to_date: null,
  full_target: null,
  pace: null,
  landing: null,
  last_year: null,
  status: null,
  split: null,
  metric: {
    ...GOAL.metric,
    key: "sales.refund_rate",
    name: "refund_rate",
    label: "Refund rate",
  },
};

it("shows a goal whose rows were refused as not available, with no numbers or status", async () => {
  media();
  await content({}, vi.fn(), {
    ...ANSWER,
    tree: [{ ...GOAL, children: [HIDDEN] }],
  });
  const row = [...host.querySelectorAll("[role='row']")].find((candidate) =>
    candidate.textContent.includes("Refund rate"),
  );
  expect(row?.textContent).toContain("Not available to you");
  expect(row?.querySelector("svg")).toBeNull();
  expect(row?.querySelector(".goal-status-cell")).toBeNull();
  expect(row?.querySelector(".goal-status")).toBeNull();
  expect(row?.textContent).not.toMatch(/\d/u);
});

it("shows an unavailable goal on the map without a bar or status", async () => {
  media();
  await content({ view: "map" }, vi.fn(), { ...ANSWER, tree: [HIDDEN] });
  const card = host.querySelector(".goal-map-card");
  expect(card?.textContent).toContain("Not available to you");
  expect(card?.querySelector("svg")).toBeNull();
});

it("names an owner by name and title and expects no email", async () => {
  media();
  const titled = {
    ...GOAL,
    metric: {
      ...GOAL.metric,
      owner: { name: "Alice", title: "Head of Growth" },
    },
  };
  await content({}, vi.fn(), { ...ANSWER, tree: [titled] });
  expect(host.textContent).toContain("Alice, Head of Growth");
  expect(host.textContent).not.toContain("@");
});

it("shows the too-many-queries refusal's message and suggestion as the page's error", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json(
          {
            code: "goals.too_many_queries",
            message: "This goals read needs 31 queries.",
            field: "split",
            value: 31,
            rule: "A goals read runs at most 30 queries.",
            suggestion: "Omit some splits or choose a plan with fewer goals.",
          },
          { status: 400 },
        ),
      ),
    ),
  );
  await page("/goals");
  const alert = host.querySelector("[role='alert']");
  expect(alert?.textContent).toContain("This goals read needs 31 queries.");
  expect(alert?.textContent).toContain(
    "Omit some splits or choose a plan with fewer goals.",
  );
  expect(host.textContent).not.toContain("Something went wrong");
});

it.each([
  [10004.9, "0.0%", "text-ink-secondary"],
  [9995.1, "0.0%", "text-ink-secondary"],
  [10005.1, "+0.1%", "text-better"],
  [9994.9, "-0.1%", "text-worse"],
])(
  "writes a goal's change on last year with %s so far as %s",
  async (soFar, text, tone) => {
    media();
    await content({}, vi.fn(), {
      ...ANSWER,
      tree: [
        {
          ...GOAL,
          so_far: String(soFar),
          last_year: "10000",
        },
      ],
    });
    const change = host.querySelector(".goal-change");
    expect(change?.textContent).toBe(text);
    expect(change?.classList.contains(tone)).toBe(true);
  },
);

it("opens on the plan file's gap and writes it as a signed difference, coloured by direction", async () => {
  media();
  await content({}, vi.fn(), {
    ...ANSWER,
    plan: { ...ANSWER.plan, target_gap: "absolute" },
    tree: [
      GOAL,
      {
        ...GOAL,
        metric: { ...GOAL.metric, key: "sales.returns", name: "returns" },
        so_far: "95",
        gap: "5",
        pace: "1.055556",
      },
    ],
  });
  const lines = [...host.querySelectorAll(".goal-gap")];
  expect(lines.map((line) => line.textContent)).toEqual([
    "-10 vs budget to date",
    "+5 vs budget to date",
  ]);
  expect(lines[0]?.classList.contains("text-worse")).toBe(true);
  expect(lines[1]?.classList.contains("text-better")).toBe(true);
  expect(host.textContent).not.toContain("89% of budget to date");
});

it("reads a lower-is-better gap the other way and gives a rate's gap in points", async () => {
  media();
  await content({ gap: "absolute" }, vi.fn(), {
    ...ANSWER,
    tree: [
      {
        ...GOAL,
        metric: { ...GOAL.metric, direction: "lower_is_better" },
        gap: "5",
      },
      {
        ...GOAL,
        metric: {
          ...GOAL.metric,
          key: "sales.conversion_rate",
          name: "conversion_rate",
          format: "0.0%",
        },
        gap: "-0.0031",
      },
    ],
  });
  const lines = [...host.querySelectorAll(".goal-gap")];
  expect(lines[0]?.textContent).toBe("+5 vs budget to date");
  expect(lines[0]?.classList.contains("text-worse")).toBe(true);
  expect(lines[1]?.textContent).toBe("-0.3 pp vs budget to date");
});

it("lets the reader switch the gap and keeps it in the address, not the plan's choice", async () => {
  media();
  const change = vi.fn();
  await content({}, change);
  expect(host.querySelectorAll(".goal-gap")[0]?.textContent).toBe(
    "89% of budget to date",
  );
  expect(
    host.querySelector("[aria-label='Show the gap to target as']"),
  ).not.toBeNull();
  await click("Absolute gap");
  expect(change).toHaveBeenCalledWith({ gap: "absolute" });
});

it("says nothing for a gap it cannot work out", async () => {
  media();
  await content({ gap: "absolute" }, vi.fn(), {
    ...ANSWER,
    tree: [{ ...GOAL, gap: null, pace: null }],
  });
  expect(host.querySelectorAll(".goal-gap")).toHaveLength(0);
});

async function unmount() {
  await act(async () => {
    await Promise.resolve();
    root?.unmount();
  });
  host.remove();
}
const market = (
  value: string,
  so_far: string | null,
  target: string | null,
  gap: string | null,
  pace: string | null,
) => ({
  value,
  so_far,
  target_to_date: target,
  full_target: target,
  pace,
  gap,
  landing: so_far,
  last_year: null,
  status: null,
});
const MARKETS = [
  market("Bahrain", "144", "114", "30", "1.26"),
  market("Oman", "76", "25", "51", "3.1"),
  market("Qatar", "800", "1075", "-275", "0.74"),
  market("UAE", "4845", "6252", "-1407", "0.77"),
  market("Unknown", null, null, null, null),
];
/** Opens the root goal's split by country over the markets above. */
async function opened(
  search: GoalsSearch,
  plan: Partial<Goals["plan"]> = {},
  change = vi.fn(),
) {
  media();
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          ...ANSWER,
          splits: [
            {
              metric: GOAL.metric.key,
              dimension: "country",
              budgeted: true,
              unavailable: false,
              rows: MARKETS,
            },
          ],
        }),
      ),
    ),
  );
  await content(search, change, {
    ...ANSWER,
    plan: { ...ANSWER.plan, ...plan },
  });
  await click("Show Net sales breakdown");
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Bahrain");
  });
}
const splitNames = () =>
  [...host.querySelectorAll(".goal-split-row .font-medium")].map(
    (name) => name.textContent,
  );
const goalNames = () =>
  [...host.querySelectorAll(".goal-row:not(.goal-split-row) .goal-name")].map(
    (name) => name.textContent,
  );

it("keeps the plan's order for a split until a sort is asked for", async () => {
  await opened({});
  expect(splitNames()).toEqual(["Bahrain", "Oman", "Qatar", "UAE", "Unknown"]);
  expect(host.querySelector("[aria-sort]")).toBeNull();
});

it.each([
  ["so_far", "asc", ["Oman", "Bahrain", "Qatar", "UAE", "Unknown"]],
  ["so_far", "desc", ["UAE", "Qatar", "Bahrain", "Oman", "Unknown"]],
  ["target", "asc", ["Oman", "Bahrain", "Qatar", "UAE", "Unknown"]],
  ["landing", "desc", ["UAE", "Qatar", "Bahrain", "Oman", "Unknown"]],
  ["name", "desc", ["Unknown", "UAE", "Qatar", "Oman", "Bahrain"]],
] as const)(
  "sorts a split's rows by %s %s, rows with no value last",
  async (sort, direction, names) => {
    await opened({
      sort,
      direction: direction === "desc" ? "desc" : undefined,
    });
    expect(splitNames()).toEqual(names);
    // The tree does not flatten: the goal still stands above its rows.
    expect(goalNames()[0]).toBe("Net sales");
  },
);

it("sorts progress by the pace on percent and by the gap in the metric's own unit on absolute", async () => {
  await opened({ sort: "progress" });
  expect(splitNames()).toEqual(["Qatar", "UAE", "Bahrain", "Oman", "Unknown"]);
  await unmount();
  await opened({ sort: "progress", gap: "absolute" });
  expect(splitNames()).toEqual(["UAE", "Qatar", "Bahrain", "Oman", "Unknown"]);
});

it("opens a split with the market furthest behind first when the plan says gap, and the reader's sort replaces it", async () => {
  await opened({}, { split_sort: "gap" });
  expect(splitNames()).toEqual(["Qatar", "UAE", "Bahrain", "Oman", "Unknown"]);
  await unmount();
  await opened({ gap: "absolute" }, { split_sort: "gap" });
  expect(splitNames()).toEqual(["UAE", "Qatar", "Bahrain", "Oman", "Unknown"]);
  await unmount();
  await opened({ sort: "name" }, { split_sort: "gap" });
  expect(splitNames()).toEqual(["Bahrain", "Oman", "Qatar", "UAE", "Unknown"]);
});

it("makes each number heading a button that cycles ascending, descending, then the plan's order", async () => {
  media();
  const change = vi.fn();
  await content({}, change);
  await click("So far");
  expect(change).toHaveBeenLastCalledWith({
    sort: "so_far",
    direction: undefined,
  });
  await unmount();
  await content({ sort: "so_far" }, change);
  await click("So far");
  expect(change).toHaveBeenLastCalledWith({
    sort: "so_far",
    direction: "desc",
  });
  await unmount();
  await content({ sort: "so_far", direction: "desc" }, change);
  await click("So far");
  expect(change).toHaveBeenLastCalledWith({
    sort: undefined,
    direction: undefined,
  });
  await click("Target to date");
  expect(change).toHaveBeenLastCalledWith({
    sort: "target",
    direction: undefined,
  });
});

it("announces the sorted column's way and lets Last year and Status be", async () => {
  media();
  await content({ sort: "landing", direction: "desc" });
  const heads = [...host.querySelectorAll("[role='columnheader']")].slice(0, 7);
  expect(heads.map((head) => head.getAttribute("aria-sort"))).toEqual([
    null,
    null,
    null,
    null,
    "descending",
    null,
    null,
  ]);
  expect(heads[5]?.querySelector("button")).toBeNull();
  expect(heads[6]?.querySelector("button")).toBeNull();
  await unmount();
  await content({ sort: "name" });
  expect(
    host.querySelector("[role='columnheader'][aria-sort='ascending']")
      ?.textContent,
  ).toBe("Goal");
});

it("names what Progress sorts by, the way the gap switch shows it", async () => {
  media();
  await content({});
  expect(
    host
      .querySelector("button[aria-label^='Progress']")
      ?.getAttribute("aria-label"),
  ).toBe("Progress, sorted by percent of target to date");
  await unmount();
  await content({ gap: "absolute" });
  expect(
    host
      .querySelector("button[aria-label^='Progress']")
      ?.getAttribute("aria-label"),
  ).toBe("Progress, sorted by absolute gap");
});

it("orders sibling goals among themselves, leaves a level that mixes units in the plan's order and says so", async () => {
  media();
  const more = {
    ...GOAL,
    split: null,
    metric: { ...GOAL.metric, key: "sales.a", name: "a", label: "A" },
  };
  const rate = {
    ...GOAL,
    split: null,
    metric: {
      ...GOAL.metric,
      key: "sales.rate",
      name: "rate",
      label: "Rate",
      unit: "rate",
      format: "0.0%",
    },
    so_far: "0.1",
    pace: "0.5",
  };
  const tree = [
    {
      ...GOAL,
      split: null,
      children: [
        { ...more, so_far: "5", pace: "0.9" },
        rate,
        {
          ...more,
          metric: { ...more.metric, key: "sales.b", name: "b", label: "B" },
          so_far: "2",
          pace: "1.1",
        },
      ],
    },
  ];
  const names = () =>
    [...host.querySelectorAll(".goal-depth-1 .goal-name")].map(
      (name) => name.textContent,
    );
  await content({ sort: "so_far" }, vi.fn(), { ...ANSWER, tree });
  expect(names()).toEqual(["A", "Rate", "B"]);
  expect(host.querySelector("[role='status']")?.textContent).toContain(
    "different units",
  );
  await unmount();
  // A pace is a ratio and a name is text: they compare across units.
  await content({ sort: "progress" }, vi.fn(), { ...ANSWER, tree });
  expect(names()).toEqual(["Rate", "A", "B"]);
  expect(host.querySelector("[role='status']")).toBeNull();
  await unmount();
  await content({ sort: "name", direction: "desc" }, vi.fn(), {
    ...ANSWER,
    tree,
  });
  expect(names()).toEqual(["Rate", "B", "A"]);
});

it("offers a Sort by control for the cards, with the same choices, and keeps the way in the address", async () => {
  media(false);
  const change = vi.fn();
  await content({ sort: "so_far" }, change);
  const select = host.querySelector<HTMLSelectElement>(
    "select[aria-label='Sort rows']",
  );
  expect(
    [...(select?.options ?? [])].map((option) => option.textContent),
  ).toEqual([
    "Plan order",
    "Goal",
    "So far",
    "Target to date",
    "Progress (percent of target to date)",
    "Landing",
  ]);
  expect(select?.value).toBe("so_far");
  await click("Ascending");
  expect(change).toHaveBeenLastCalledWith({ direction: "desc" });
  await act(async () => {
    await Promise.resolve();
    if (select) {
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  expect(change).toHaveBeenLastCalledWith({
    sort: undefined,
    direction: undefined,
  });
});

it("reads sort and direction from the address and drops what it does not know", () => {
  expect(goalsSearch({ sort: "so_far", direction: "desc" })).toMatchObject({
    sort: "so_far",
    direction: "desc",
  });
  expect(goalsSearch({ sort: "landing" })).toMatchObject({
    sort: "landing",
    direction: undefined,
  });
  // A direction alone, or a column that is not one, is not kept.
  expect(goalsSearch({ direction: "desc" })).toMatchObject({
    sort: undefined,
    direction: undefined,
  });
  expect(goalsSearch({ sort: "gap", direction: "desc" })).toMatchObject({
    sort: undefined,
    direction: undefined,
  });
});
