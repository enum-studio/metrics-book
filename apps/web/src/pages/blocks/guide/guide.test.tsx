import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { treeQuery, type Tree } from "../../../api/catalog";
import { api, ApiError } from "../../../api/client";
import { meQuery } from "../../../shell/theme";
import { pageQuery, type Page } from "../../data";
import { pageFilters } from "../../filters";
import { useDialogs } from "../../../shell/dialog-test";
import {
  close,
  DAYS,
  openAt,
  PAGE,
  seedRead,
  SHELL,
  TODAY,
} from "../../test-open";
import { tileQuery } from "../data";
import { barsOf } from "../bridge";
import { pointsText } from "../../../shell/text";
import { bridgeQuery, driversQuery } from "./queries";
import { guideRanges } from "../../filters";
import { changePill, guideFilters } from "./value";
import { STANDARD_LAYOUT } from "../../test-layouts";

useDialogs();
afterEach(close);

const GUIDE: Page = {
  days: DAYS,
  path: "guides/how",
  title: "How it works",
  subtitle: "",
  kind: "guide",
  layout_definition: STANDARD_LAYOUT,
  filters: [],
  parameter: null,
  sections: [],
  exports: [],
  csv: true,
  family: null,
};
const SALES = { dataset: "shop", metric: "net_sales" };
const ranges = () => guideRanges(DAYS);
const PERIOD = () => ({
  from: ranges().range.start,
  to: ranges().range.end,
  comparison_from: ranges().comparison.start,
  comparison_to: ranges().comparison.end,
});

/** The guide page holding these blocks and whatever the test seeds into the cache. */
const show = (
  blocks: Page["sections"][number]["blocks"],
  seed: (client: QueryClient) => void,
  extra: Partial<Page> = {},
) =>
  openAt("/pages/guides/how", (client) => {
    client.setQueryData(pageQuery(GUIDE.path).queryKey, {
      ...GUIDE,
      ...extra,
      sections: [{ blocks }],
    });
    seed(client);
  });
const block = (name: string) => {
  const found = document.querySelector(`[data-block=${name}]`);
  if (found === null) throw new Error(`no ${name} block`);
  return found;
};

const filters = () =>
  guideFilters(
    pageFilters(SHELL.filters, {}, { today: TODAY, weekStarts: "monday" }),
  );
const tile = (
  client: QueryClient,
  metric: { dataset: string; metric: string },
  value: number | null,
  comparison: number | null,
  direction: "higher" | "lower" | null = "higher",
) =>
  client.setQueryData(tileQuery(metric, filters(), null, false).queryKey, {
    data: {
      current: { value, columns: [], rows: [] },
      comparison: null,
      spark: null,
    },
    label: metric.metric,
    format: "#,##0",
    direction,
    value,
    comparison,
    spark: [],
  });
const refuse = (client: QueryClient, key: readonly unknown[]) => {
  void client
    .query({
      queryKey: key,
      queryFn: () =>
        Promise.reject(new ApiError(403, "forbidden", "Not allowed")),
      retry: false,
    })
    .catch(() => undefined);
};
const tree = (
  metrics: { name: string; label: string; tier?: string; tags?: string[] }[],
): Tree => ({
  bridge: null,
  domains: [
    {
      name: "sales",
      metrics: metrics.map((metric) => ({
        dataset: "shop",
        tier: metric.tier ?? null,
        tags: metric.tags ?? [],
        summary: `About ${metric.name}`,
        ...metric,
      })),
    },
  ],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc", synced_at: "2026-11-24T00:00:00Z" },
});
const equation = (client: QueryClient, whereItSits: unknown) => {
  client.setQueryData(["catalog", "metric", "shop", "net_sales"], {
    name: "net_sales",
    label: "Net sales",
    tags: [],
    where_it_sits: whereItSits,
  });
  client.setQueryData(
    treeQuery.queryKey,
    tree([
      { name: "net_sales", label: "Net sales" },
      { name: "orders", label: "Orders" },
      { name: "returns", label: "Returns" },
    ]),
  );
};

it("shows a value and a change on every card of an equation and sets the result apart", async () => {
  await show([{ equation: { metric: SALES } }], (client) => {
    equation(client, {
      parent: null,
      siblings: [],
      children: [
        { metric: "orders", sign: 1, dataset: "shop" },
        { metric: "returns", sign: -1, dataset: "shop" },
      ],
    });
    tile(client, { dataset: "shop", metric: "orders" }, 1200, 1000);
    tile(client, { dataset: "shop", metric: "returns" }, 90, 100);
    tile(client, SALES, 1110, 900);
  });
  const cards = [...block("equation").querySelectorAll("[data-equation-card]")];
  expect(
    cards.map((card) => [
      card.querySelector("a")?.textContent,
      card.querySelector("[data-guide-value]")?.textContent,
      card.querySelector("[data-guide-change]")?.textContent,
    ]),
  ).toEqual([
    ["Orders", "1,200", "↑ 20.0%"],
    ["Returns", "90", "↓ 10.0%"],
    ["Net sales", "1,110", "↑ 23.3%"],
  ]);
  // Returns are lower-is-better only by tag; this fixture says higher, so a fall is worse.
  expect(
    cards[1]
      ?.querySelector("[data-guide-change]")
      ?.getAttribute("data-verdict"),
  ).toBe("worse");
  expect(cards.map((card) => card.hasAttribute("data-result"))).toEqual([
    false,
    false,
    true,
  ]);
});

it("shows the parent alone with Not visible to you when a term is hidden", async () => {
  await show([{ equation: { metric: SALES } }], (client) => {
    equation(client, {
      parent: null,
      siblings: [],
      // The api drops a sum with a hidden term; even if it sent visible
      // children, none may be drawn beside the hidden one.
      children: [{ metric: "orders", sign: 1, dataset: "shop" }],
      incomplete: true,
    });
    tile(client, { dataset: "shop", metric: "orders" }, 1200, 1000);
    tile(client, SALES, 1110, 900);
  });
  const cards = [...block("equation").querySelectorAll("[data-equation-card]")];
  expect(cards).toHaveLength(2);
  expect(cards[0]?.textContent).toBe("Not visible to you");
  expect(cards[1]?.querySelector("[data-guide-value]")?.textContent).toBe(
    "1,110",
  );
  expect(block("equation").textContent).not.toContain("Orders");
  expect(block("equation").textContent).not.toContain("1,200");
});

it("opens each equation metric in the sheet", async () => {
  await show([{ equation: { metric: SALES } }], (client) => {
    equation(client, {
      parent: null,
      siblings: [],
      children: [{ metric: "orders", sign: 1, dataset: "shop" }],
    });
  });
  expect(
    [...block("equation").querySelectorAll("a")].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([
    "/catalog/metrics/shop/orders",
    "/catalog/metrics/shop/net_sales",
  ]);
});

const line = (
  metric: string,
  kind: "start" | "step" | "subtotal",
  sign: 1 | -1 | null,
  value: string,
  share: number,
) => ({
  visible: true as const,
  dataset: "shop",
  metric,
  label: metric.replace("_", " "),
  kind,
  sign,
  value,
  comparison: null,
  share,
});
const BRIDGE = {
  dataset: "shop",
  metric: "profit",
  label: "Profit",
  period: PERIOD(),
  truncated: false,
  lines: [
    line("sales", "start", null, "1000", 1),
    line("costs", "step", -1, "400", 0.4),
    line("gross", "subtotal", null, "600", 0.6),
    line("shipping", "step", 1, "50", 0.05),
  ],
};
const seedBridge = (
  client: QueryClient,
  data: unknown,
  metric = { dataset: "shop", metric: "profit" },
) => {
  client.setQueryData(bridgeQuery(metric, ranges()).queryKey, data as never);
  for (const name of ["sales", "costs", "gross", "shipping"])
    client.setQueryData(
      ["guide", "format", { dataset: "shop", metric: name }],
      "#,##0",
    );
};

it("draws a bridge with signed steps, bold subtotals and each line's share of the start", async () => {
  await show(
    [{ bridge: { metric: { dataset: "shop", metric: "profit" } } }],
    (client) => {
      seedBridge(client, BRIDGE);
    },
  );
  const rows = [...block("bridge").querySelectorAll("[data-bridge-row]")];
  expect(
    rows.map((row) => [
      row.getAttribute("data-kind"),
      row.querySelector("a")?.textContent.trim(),
      row.querySelector("[data-bridge-value]")?.textContent,
      row.querySelector("[data-bridge-share]")?.textContent,
    ]),
  ).toEqual([
    ["start", "sales", "1,000", "100%"],
    ["step", "− costs", "400", "40%"],
    ["subtotal", "gross", "600", "60%"],
    ["step", "+ shipping", "50", "5%"],
  ]);
  expect(rows[2]?.className).toContain("font-semibold");
  expect(rows[1]?.className).not.toContain("font-semibold");
  expect(
    rows.map((row) => row.querySelector("rect")?.getAttribute("class")),
  ).toEqual(["fill-ink-secondary", "fill-worse", "fill-accent", "fill-better"]);
  expect(block("bridge").querySelector("[data-bridge-truncated]")).toBeNull();
  expect(block("bridge").querySelector("[style]")).toBeNull();
});

it("names a bridge's lines by their short names, with the full name behind each", async () => {
  await show(
    [{ bridge: { metric: { dataset: "shop", metric: "profit" } } }],
    (client) => {
      seedBridge(client, {
        ...BRIDGE,
        lines: BRIDGE.lines.map((line) =>
          "kind" in line && line.kind === "start"
            ? { ...line, label: "Total net sales", short_name: "Sales" }
            : line,
        ),
      });
      client.setQueryData(
        treeQuery.queryKey,
        tree([{ name: "sales", label: "Total net sales" }]),
      );
    },
  );
  const link = block("bridge").querySelector("[data-bridge-row] a");
  expect(link?.textContent).toBe("Sales");
  expect(link?.getAttribute("aria-description")).toBe(
    "Total net sales: About sales",
  );
  expect(block("bridge").textContent).toContain("Share of Sales");
});

it("places bars from the running total and restarts them at a subtotal", () => {
  const bars = barsOf(BRIDGE.lines);
  expect(bars[0]).toEqual({ x: 0, width: 100 });
  // The cost falls from 1000 to 600 on a track that tops out at 1000.
  expect(bars[1]).toEqual({ x: 60, width: 40 });
  expect(bars[2]).toEqual({ x: 0, width: 60 });
  expect(bars[3]).toEqual({ x: 60, width: 5 });
});

it("says Not visible to you for a hidden line, with no visible sibling drawn beside it", async () => {
  const hidden = {
    ...BRIDGE,
    lines: [{ visible: false as const }, BRIDGE.lines[2]],
  };
  expect(barsOf(hidden.lines as never)[0]).toBeNull();
  await show(
    [{ bridge: { metric: { dataset: "shop", metric: "profit" } } }],
    (client) => {
      seedBridge(client, hidden);
    },
  );
  const rows = [...block("bridge").querySelectorAll("[data-bridge-row]")];
  // The api collapses an edge with a hidden term: the hidden marker and the subtotal only.
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toBe("Not visible to you");
  expect(rows[0]?.querySelector("a")).toBeNull();
  expect(rows[1]?.getAttribute("data-kind")).toBe("subtotal");
  expect(
    block("bridge").querySelector("[data-guide-period]")?.textContent,
  ).toBe("Last 90 days against last year");
});

it.each([
  ["", "Last 90 days against last year"],
  ["?country=DK", "Last 90 days against last year · Page filters not applied"],
])(
  "says under a bridge on a page at %s which numbers it holds",
  async (search, words) => {
    await openAt(`/pages/sales/overview${search}`, (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        filters: ["period", "country"],
        sections: [
          {
            blocks: [
              { bridge: { metric: { dataset: "shop", metric: "profit" } } },
            ],
          },
        ],
      });
      seedBridge(client, BRIDGE);
    });
    expect(
      block("bridge").querySelector("[data-guide-period]")?.textContent,
    ).toBe(words);
  },
);

it("notes a truncated bridge", async () => {
  await show(
    [{ bridge: { metric: { dataset: "shop", metric: "profit" } } }],
    (client) => {
      seedBridge(client, { ...BRIDGE, truncated: true });
    },
  );
  expect(
    block("bridge").querySelector("[data-bridge-truncated]"),
  ).not.toBeNull();
});

const term = (metric: string, points: number | null) => ({
  visible: true as const,
  dataset: "shop",
  metric,
  label: metric.replace("_", " "),
  current: "120",
  prior: "100",
  points,
});
const DRIVERS = {
  dataset: "shop",
  metric: "sales",
  label: "Sales",
  period: PERIOD(),
  current: "1200",
  prior: "1000",
  change: 0.2,
  sentence: "Sales rose 20% because orders grew and baskets got bigger.",
  terms: [term("orders", 0.12), term("basket_value", -0.032)],
  influences: [
    {
      visible: true as const,
      dataset: "shop",
      metric: "sessions",
      label: "Sessions",
      direction: "same way" as const,
      reason: "more visits bring more orders.",
      current: "10",
      prior: "9",
    },
    { visible: false as const },
  ],
};

it("shows the api's sentence, the terms with their points and the influences", async () => {
  expect(pointsText(0.032, { locale: "en-GB", currency: "EUR" })).toBe(
    "+3.2 points",
  );
  await show([{ drivers: { metric: SALES } }], (client) => {
    client.setQueryData(driversQuery(SALES, ranges()).queryKey, DRIVERS);
    for (const name of ["orders", "basket_value"])
      client.setQueryData(
        ["guide", "format", { dataset: "shop", metric: name }],
        "#,##0",
      );
  });
  const drivers = block("drivers");
  expect(drivers.querySelector("[data-drivers-sentence]")?.textContent).toBe(
    DRIVERS.sentence,
  );
  expect(
    [...drivers.querySelectorAll("[data-driver-term]")].map((row) => [
      row.querySelector("a")?.textContent,
      row.querySelector("[data-driver-points]")?.textContent,
    ]),
  ).toEqual([
    ["orders", "+12.0 points"],
    ["basket value", "−3.2 points"],
  ]);
  const influence = drivers.querySelector("[data-influence]");
  expect(influence?.querySelector("a")?.textContent).toBe("Sessions");
  expect(influence?.textContent).toContain("Same way");
  expect(influence?.textContent).toContain("More visits bring more orders.");
  expect(
    [...drivers.querySelectorAll("[data-hidden]")].map(
      (node) => node.textContent,
    ),
  ).toEqual(["Not visible to you"]);
  expect(drivers.querySelector("[data-guide-period]")?.textContent).toBe(
    "Last 90 days against last year",
  );
});

it("draws no visible term beside a hidden one: the parent stands alone", async () => {
  await show([{ drivers: { metric: SALES } }], (client) => {
    client.setQueryData(driversQuery(SALES, ranges()).queryKey, {
      ...DRIVERS,
      terms: [{ visible: false as const }],
      sentence: "Sales rose 20%.",
      influences: [],
    });
  });
  const drivers = block("drivers");
  expect(drivers.querySelectorAll("[data-driver-term]")).toHaveLength(0);
  const parent = drivers.querySelector("[data-driver-terms] [data-hidden]");
  expect(parent?.querySelector("a")?.textContent).toBe("Sales");
  expect(parent?.textContent).toContain("Not visible to you");
  expect(drivers.textContent).not.toContain("orders");
  // The label is written as the api sends it.
  expect(drivers.querySelector("h3")?.textContent).toBe("Why Sales moved");
});

it("says Not visible to you when the block's own metric is hidden", async () => {
  await show(
    [
      { drivers: { metric: SALES } },
      { bridge: { metric: { dataset: "shop", metric: "profit" } } },
      { equation: { metric: SALES } },
    ],
    (client) => {
      refuse(client, driversQuery(SALES, ranges()).queryKey);
      refuse(
        client,
        bridgeQuery({ dataset: "shop", metric: "profit" }, ranges()).queryKey,
      );
      refuse(client, ["catalog", "metric", "shop", "net_sales"]);
      client.setQueryData(treeQuery.queryKey, tree([]));
    },
  );
  await new Promise((resolve) => setTimeout(resolve));
  for (const name of ["drivers", "bridge", "equation"]) {
    expect(block(name).textContent).toBe("Not visible to you");
    expect(block(name).querySelector("[role=alert]")).toBeNull();
  }
});

it("collapses an equation to the parent when a term's value is not visible", async () => {
  await show([{ equation: { metric: SALES } }], (client) => {
    equation(client, {
      parent: null,
      siblings: [],
      children: [
        { metric: "orders", sign: 1, dataset: "shop" },
        { metric: "returns", sign: -1, dataset: "shop" },
      ],
    });
    tile(client, { dataset: "shop", metric: "orders" }, 1200, 1000);
    refuse(
      client,
      tileQuery({ dataset: "shop", metric: "returns" }, filters(), null, false)
        .queryKey,
    );
    tile(client, SALES, 1110, 900);
  });
  const eq = block("equation");
  await vi.waitFor(() => {
    expect(eq.querySelector("[data-hidden-terms]")).not.toBeNull();
  });
  expect(eq.textContent).not.toContain("Orders");
  expect(eq.textContent).not.toContain("1,200");
  expect(eq.textContent).toContain("Not visible to you");
  expect(
    eq.querySelector("[data-result] [data-guide-value]")?.textContent,
  ).toBe("1,110");
});

it("draws nothing but the parent's wait while a term is pending, then collapses when it answers 403", async () => {
  let refuseTerm: (error: unknown) => void = () => undefined;
  await show([{ equation: { metric: SALES } }], (client) => {
    equation(client, {
      parent: null,
      siblings: [],
      children: [
        { metric: "orders", sign: 1, dataset: "shop" },
        { metric: "returns", sign: -1, dataset: "shop" },
      ],
    });
    tile(client, { dataset: "shop", metric: "orders" }, 1200, 1000);
    tile(client, SALES, 1110, 900);
    void client
      .query({
        queryKey: tileQuery(
          { dataset: "shop", metric: "returns" },
          filters(),
          null,
          false,
        ).queryKey,
        queryFn: () =>
          new Promise((_, reject) => {
            refuseTerm = reject;
          }),
        retry: false,
      })
      .catch(() => undefined);
  });
  const eq = block("equation");
  expect(eq.textContent).not.toContain("Orders");
  expect(eq.textContent).not.toContain("1,200");
  expect(eq.querySelector("[data-equation-card]")).toBeNull();
  act(() => {
    refuseTerm(new ApiError(403, "forbidden", "Not allowed"));
  });
  await vi.waitFor(() => {
    expect(eq.querySelector("[data-hidden-terms]")).not.toBeNull();
  });
  expect(eq.textContent).not.toContain("Orders");
  expect(eq.textContent).not.toContain("1,200");
  expect(
    eq.querySelector("[data-result] [data-guide-value]")?.textContent,
  ).toBe("1,110");
});

it("says Could not load this value, not Loading, when the account query errors", async () => {
  await show([{ equation: { metric: SALES } }], (client) => {
    equation(client, {
      parent: null,
      siblings: [],
      children: [{ metric: "orders", sign: 1, dataset: "shop" }],
    });
    // The account request fails every time it is made.
    client.removeQueries({ queryKey: meQuery.queryKey });
    client.setQueryDefaults(meQuery.queryKey, {
      retry: false,
      queryFn: () => Promise.reject(new ApiError(500, "failed", "Down")),
    });
  });
  await new Promise((resolve) => setTimeout(resolve));
  const alert = document.querySelector("[data-block] [role=alert]");
  expect(alert?.textContent).toBe("Could not load this value");
  expect(document.body.textContent).not.toContain("Loading");
});

it("reads the guide period in the sheet on a guide with no filter bar", async () => {
  const { router } = await show(
    [{ prose: { text: "Read [[net_sales]] first." } }],
    (client) => {
      client.setQueryData(
        treeQuery.queryKey,
        tree([{ name: "net_sales", label: "Net sales" }]),
      );
      client.setQueryData(["catalog", "metric", "shop", "net_sales"], {
        name: "net_sales",
        label: "Net sales",
        dataset: "shop",
        tags: [],
        format: "#,##0",
      });
      tile(client, SALES, 1110, 900);
    },
  );
  await expect.poll(() => block("prose").querySelector("a")).not.toBeNull();
  const link = block("prose").querySelector<HTMLElement>("a");
  await act(async () => {
    link?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({ metric: "shop.net_sales" });
  const value = document.querySelector("[data-sheet-value] strong");
  expect(value?.textContent).toBe("1,110");
  expect(
    document.querySelector("[data-side-sheet] [data-guide-period]")
      ?.textContent,
  ).toBe("Last 90 days against last year");
});

const AREAS: Partial<Page> = {
  areas: [
    {
      name: "sales",
      label: "Sales",
      line: "Orders in",
      question: "What do customers buy?",
      order: 1,
    },
  ],
};
const star = (name: string) => ({
  name,
  label: name.toUpperCase(),
  tier: "north_star",
  tags: ["tier:north_star", "importance:critical"],
});

it("gives each area's headline metrics their value, and says so for a hidden one", async () => {
  await show(
    [{ areas: {} }],
    (client) => {
      client.setQueryData(
        treeQuery.queryKey,
        tree([star("gmv"), star("margin")]),
      );
      tile(client, { dataset: "shop", metric: "gmv" }, 5000, 4000);
      refuse(
        client,
        tileQuery({ dataset: "shop", metric: "margin" }, filters(), null, false)
          .queryKey,
      );
    },
    AREAS,
  );
  await new Promise((resolve) => setTimeout(resolve));
  const rows = [...block("areas").querySelectorAll("[data-area-headline]")];
  expect(
    rows.map((row) => [
      row.querySelector("a")?.textContent,
      row.querySelector("[data-guide-value]")?.textContent ??
        row.querySelector("[data-not-visible]")?.textContent,
    ]),
  ).toEqual([
    ["GMV", "5,000"],
    ["MARGIN", "Not visible to you"],
  ]);
  for (const row of rows) {
    expect(row.className).toContain("grid-cols-[minmax(0,1fr)_auto]");
    expect(row.querySelector("a")?.className).toContain("truncate");
    const figure = row.querySelector("[data-guide-value]")?.parentElement;
    const text = figure ?? row.querySelector("[data-not-visible]");
    expect(text?.className).toContain("whitespace-nowrap");
    expect(text?.className).toContain("shrink-0");
    expect(text?.className).not.toContain("min-w-0");
    if (figure !== null && figure !== undefined) {
      expect(figure.className).toContain("flex-wrap");
      expect(figure.className).toContain("justify-end");
      expect(figure.querySelector("[data-guide-value]")?.className).toContain(
        "whitespace-nowrap",
      );
    }
  }
});

const rowOf = (heading: string) =>
  [...document.querySelectorAll("[data-tier-row]")].find(
    (row) => row.getAttribute("data-tier-row") === heading,
  );
const titles = (heading: string) =>
  [...(rowOf(heading)?.querySelectorAll("[data-metric-card] a") ?? [])].map(
    (link) => link.textContent,
  );

it("groups an area's metrics in tier rows, critical first, without building blocks or plan metrics", async () => {
  await show(
    [{ metrics: { area: "sales", show: 10 } }],
    (client) => {
      client.setQueryData(
        treeQuery.queryKey,
        tree([
          star("gmv"),
          {
            name: "calm",
            label: "Calm",
            tier: "driver",
            tags: ["importance:low"],
          },
          {
            name: "key",
            label: "Key",
            tier: "driver",
            tags: ["importance:critical"],
          },
          { name: "floor", label: "Floor", tier: "guardrail", tags: [] },
          { name: "why", label: "Why", tier: "diagnostic", tags: [] },
          {
            name: "part",
            label: "Part",
            tier: "driver",
            tags: ["role:building_block", "importance:critical"],
          },
          {
            name: "plan_gmv",
            label: "Plan gmv",
            tier: "driver",
            tags: ["importance:critical"],
          },
        ]),
      );
    },
    AREAS,
  );
  expect(
    [...document.querySelectorAll("[data-tier-row]")].map((row) =>
      row.getAttribute("data-tier-row"),
    ),
  ).toEqual([
    "What it aims at",
    "What moves it",
    "What must not break",
    "What explains it",
  ]);
  expect(titles("What it aims at")).toEqual(["GMV"]);
  expect(titles("What moves it")).toEqual(["Key", "Calm"]);
  expect(titles("What must not break")).toEqual(["Floor"]);
  expect(titles("What explains it")).toEqual(["Why"]);
  expect(document.querySelector("main")?.textContent).not.toContain("Part");
  expect(document.body.textContent).not.toContain("Plan gmv");
  expect(
    rowOf("What moves it")?.querySelector("[data-importance]")?.textContent,
  ).toBe("Critical");
});

it("opens the sheet from a metric link in a prose block on a guide", async () => {
  const { router } = await show(
    [{ prose: { text: "Read [[net_sales]] first." } }],
    (client) => {
      client.setQueryData(
        treeQuery.queryKey,
        tree([{ name: "net_sales", label: "Net sales" }]),
      );
    },
  );
  const link = block("prose").querySelector<HTMLElement>("a");
  expect(link?.textContent).toBe("Net sales");
  await act(async () => {
    link?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/pages/guides/how");
  expect(router.state.location.search).toEqual({ metric: "shop.net_sales" });
});

it("settles an equation whose reads are rate limited instead of refetching them in a loop", async () => {
  let reads = 0;
  vi.spyOn(api, "GET").mockImplementation(() => {
    reads += 1;
    return Promise.reject(new ApiError(429, "rate_limited", "Rate limited"));
  });
  await show([{ equation: { metric: SALES } }], (client) => {
    equation(client, {
      parent: null,
      siblings: [],
      children: [
        { metric: "orders", sign: 1, dataset: "shop" },
        { metric: "returns", sign: -1, dataset: "shop" },
      ],
    });
    // The page read has answered; each card reads its metric's definition.
    seedRead(client, { path: GUIDE.path });
    // Only the cards' own reads run; the catalog answers above are seeded.
    client.setQueryDefaults(["pages", "tile"], { enabled: true });
    client.setQueryDefaults(["catalog", "metric"], { enabled: true });
  });
  const eq = block("equation");
  await vi.waitFor(() => {
    expect(eq.querySelectorAll("[role=alert]")).toHaveLength(3);
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Each of the three cards reads at most twice: once for the block, once as
  // its own card mounts on the failed read. The loop made thousands.
  expect(reads).toBeLessThanOrEqual(6);
  expect(eq.textContent).not.toContain("Loading");
});

it.each([
  [0.00049, "0.0%", "flat"],
  [-0.00049, "0.0%", "flat"],
  [0.00051, "↑ 0.1%", "better"],
  [-0.00051, "↓ 0.1%", "worse"],
])(
  "writes a guide pill of %s as %s, neutral when it rounds to zero",
  (change, text, said) => {
    const pill = changePill(change, "higher", DEFAULT_NUMBER_BRAND);
    expect(pill.text).toBe(text);
    expect(pill.verdict).toBe(said);
  },
);
