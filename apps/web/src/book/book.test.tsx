import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import type * as apiClient from "../api/client";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { ownHomeQuery } from "../api/curation";
import { pageQuery, shellQuery, type Shell } from "../pages/data";
import { metricQuery, type Metric } from "../catalog/metric/queries";
import { metricQuery as valuesMetricQuery } from "../catalog/values/queries";
import { tileQuery } from "../pages/blocks/data";
import { guideFilters } from "../pages/blocks/guide/value";
import { pageFilters } from "../pages/filters";
import { useDialogs } from "../shell/dialog-test";
import { close, openAt, PAGE, SHELL, TODAY } from "../pages/test-open";
import type { AreaAnswer, Book } from "./area-api";
import { areaQuery, bookNavQuery, bookQuery } from "./data";

// An absolute origin, so a test's fetch stub sees the request.
vi.mock("../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});
useDialogs();
afterEach(() => {
  close();
  for (const key of Object.keys(localStorage))
    if (key.startsWith("mb-page-rail:")) localStorage.removeItem(key);
});

const BOOK_SHELL: Shell = {
  ...SHELL,
  // The shell lists the Metrics Book section whenever the reader sees a book group.
  guides: [{ key: "book", title: "Metrics Book", pages: [] }],
  groups: [
    {
      name: "Metrics Book",
      book: true,
      pages: [
        {
          path: "book/money",
          title: "How the shop makes money",
          kind: "guide",
          badge: null,
          icon: null,
          reading_minutes: 8,
          subpages: [],
        },
        {
          path: "book/names",
          title: "Reading a metric's name",
          kind: "guide",
          badge: null,
          icon: null,
          reading_minutes: 3,
          subpages: [],
        },
      ],
    },
    ...SHELL.groups,
  ],
};

const NONE = {
  value: null,
  comparison: null,
  change: null,
  format: null,
  direction: null,
};
const figure = (value: string, change: number) => ({
  value,
  comparison: "1000",
  change,
  format: null,
  direction: null,
});

const area = (name: string, label: string) => ({
  name,
  label,
  line: `${label} line`,
  question: `What is ${label}?`,
  order: null,
  metric_count: 7,
  reading_minutes: 3,
  headline: [
    {
      dataset: "shop",
      metric: `${name}_total`,
      label: `${label} total`,
      ...figure("1200.5", 0.125),
    },
    { dataset: "shop", metric: `${name}_rate`, label: null, ...NONE },
  ],
});

const guides = [
  {
    path: "book/money",
    title: "How the shop makes money",
    subtitle: "The one sum behind every number.",
    reading_minutes: 8,
    headline: {
      dataset: "shop",
      metric: "profit_total",
      label: null,
      ...figure("98765", -0.04),
    },
  },
  {
    path: "book/names",
    title: "Reading a metric's name",
    subtitle: "Five minutes here saves a wrong number later.",
    reading_minutes: 3,
    headline: null,
  },
];

const areas = [
  area("profit", "Profit"),
  area("sales", "Sales"),
  area("site", "Site"),
];

const PERIOD = {
  from: "2026-08-26",
  to: "2026-11-23",
  comparison_from: "2025-08-26",
  comparison_to: "2025-11-23",
};

const finance: Book = {
  guides,
  areas,
  period: PERIOD,
  values_truncated: false,
  values_read: true,
  team: { role: "finance", heading: "Finance", areas: ["profit", "sales"] },
};
const everyone: Book = {
  guides,
  areas,
  team: null,
  period: PERIOD,
  values_truncated: false,
  values_read: true,
};

const curated = {
  fallback: false,
  next_cursor: null,
  sections: [
    {
      role: "finance",
      heading: "Finance",
      items: [],
      item_count: 0,
      declared: true,
      revision: "1",
    },
  ],
};

/** The Team switcher's choice lives in this browser, so a test sets it first. */
const chooseTeam = (role: string) => {
  localStorage.setItem("mb-page-rail:team:person:viewer", role);
};

function seedBook(client: QueryClient) {
  client.setQueryData(shellQuery.queryKey, structuredClone(BOOK_SHELL));
  client.setQueryData(ownHomeQuery.queryKey, curated);
  client.setQueryData(bookQuery("finance").queryKey, finance);
  client.setQueryData(bookQuery("").queryKey, everyone);
  client.setQueryData(bookNavQuery("finance").queryKey, {
    ...finance,
    values_read: false,
  });
  client.setQueryData(bookNavQuery("").queryKey, {
    ...everyone,
    values_read: false,
  });
}

const rail = () => {
  const found = document.querySelector("aside[aria-label=Navigation]");
  if (found === null) throw new Error("no rail");
  return found;
};
/** The links of the Guides tree, in the sheet's own left column. */
const hrefs = () =>
  [
    ...document.querySelectorAll(
      "main .guides-layout-tree nav[aria-label=Guides] a",
    ),
  ].map((link) => link.getAttribute("href"));

it("puts Guides in Resources after Terms, and the Guides tree in the page while in Guides", async () => {
  chooseTeam("finance");
  await openAt("/book/areas/sales", seedBook);
  const resources = rail().querySelector("nav[aria-label=Main]");
  const links = [...(resources?.querySelectorAll("a") ?? [])].map((link) =>
    link.getAttribute("href"),
  );
  // One entry, no sub links under it: the column stays the workspace's.
  expect(links.slice(0, 3)).toEqual([
    "/catalog/metrics",
    "/catalog/terms",
    "/guides",
  ]);
  expect(rail().querySelector("nav[aria-label=Guides]")).toBeNull();
  // The tree in the sheet: Overview, then the Metrics Book's Overview, the
  // start guide, the team's areas and the other guides.
  const guides = document.querySelector(
    "main .guides-layout-tree nav[aria-label=Guides]",
  );
  expect(
    [...(guides?.querySelectorAll("a") ?? [])].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([
    "/guides",
    "/book",
    "/pages/book/money",
    "/book/areas/profit",
    "/book/areas/sales",
    "/pages/book/names",
  ]);
  expect(guides?.querySelector("section")?.getAttribute("aria-label")).toBe(
    "Metrics Book",
  );
  // The entry is the parent, the tree's row the current page.
  expect(
    resources?.querySelector("a[href='/guides']")?.getAttribute("aria-current"),
  ).toBe("true");
  expect(
    guides
      ?.querySelector("a[href='/book/areas/sales']")
      ?.getAttribute("aria-current"),
  ).toBe("page");
  // An area page takes part in Previous and Next like any row.
  expect(
    [
      ...document.querySelectorAll(
        "main nav[aria-label='Previous and next'] a",
      ),
    ].map((link) => link.getAttribute("href")),
  ).toEqual(["/book/areas/profit", "/pages/book/names"]);
  // The first screen of the file loads the routes: allow for a busy machine.
}, 30_000);

it("marks /book current in the tree, between the Guides overview and the start guide", async () => {
  chooseTeam("finance");
  await openAt("/book", seedBook);
  expect(
    document
      .querySelector("main nav[aria-label=Guides] a[href='/book']")
      ?.getAttribute("aria-current"),
  ).toBe("page");
  // /book has Previous and Next too: the Guides overview, then the start guide.
  expect(
    [
      ...document.querySelectorAll(
        "main nav[aria-label='Previous and next'] a",
      ),
    ].map((link) => link.getAttribute("href")),
  ).toEqual(["/guides", "/pages/book/money"]);
});

it("shows only the Guides entry, and no tree, outside Guides", async () => {
  chooseTeam("finance");
  await openAt("/pages/sales/overview", seedBook);
  const outside = [...rail().querySelectorAll("nav[aria-label=Main] a")].map(
    (link) => link.getAttribute("href"),
  );
  expect(outside.slice(0, 3)).toEqual([
    "/catalog/metrics",
    "/catalog/terms",
    "/guides",
  ]);
  expect(document.querySelector("nav[aria-label=Guides]")).toBeNull();
  expect(
    rail().querySelector("a[href='/guides']")?.getAttribute("aria-current"),
  ).toBeNull();
  expect(
    [...rail().querySelectorAll("nav[aria-label=Pages] section")].map(
      (section) => section.getAttribute("aria-label"),
    ),
  ).toEqual(["Management", "Guides"]);
});

it("shows only the Guides entry in the collapsed rail", async () => {
  chooseTeam("finance");
  localStorage.setItem("mb-nav-collapsed", "1");
  try {
    await openAt("/book/areas/sales", seedBook);
    const resources = rail().querySelector("nav[aria-label=Main]");
    expect(resources?.querySelector("a[href='/guides']")).not.toBeNull();
    expect(rail().querySelector("nav[aria-label=Guides]")).toBeNull();
    expect(resources?.querySelector("a[href='/book/areas/sales']")).toBeNull();
  } finally {
    localStorage.removeItem("mb-nav-collapsed");
  }
});

it("reads the sidebar's book without values and the overview's with them", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    urls.push(request.url);
    return Promise.resolve(Response.json({ ...finance, values_read: false }));
  });
  try {
    const client = new QueryClient();
    await client.query(bookNavQuery("finance"));
    await client.query(bookNavQuery(""));
    await client.query(bookQuery("finance"));
  } finally {
    vi.unstubAllGlobals();
  }
  expect(
    urls.map((url) => {
      const asked = new URL(url, "http://x");
      return `${asked.pathname}${asked.search}`;
    }),
  ).toEqual([
    "/api/v1/book?team=finance&values=false",
    "/api/v1/book?values=false",
    "/api/v1/book?team=finance",
  ]);
});

it("reads the values-free book for the sidebar in the book, and nothing outside it", async () => {
  chooseTeam("finance");
  const asked: string[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    const url = new URL(request.url);
    // Only the book answers; anything else waits.
    if (url.pathname !== "/api/v1/book") return new Promise(() => undefined);
    asked.push(`${url.pathname}${url.search}`);
    return Promise.resolve(Response.json({ ...finance, values_read: false }));
  });
  try {
    await openAt("/pages/sales/overview", (client) => {
      client.setQueryData(shellQuery.queryKey, structuredClone(BOOK_SHELL));
      client.setQueryData(ownHomeQuery.queryKey, curated);
    });
    expect(asked).toEqual([]);
    close();
    await openAt("/pages/book/names", (client) => {
      client.setQueryData(shellQuery.queryKey, structuredClone(BOOK_SHELL));
      client.setQueryData(ownHomeQuery.queryKey, curated);
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(hrefs()).toContain("/book/areas/sales");
      });
    });
  } finally {
    vi.unstubAllGlobals();
  }
  expect(asked).toEqual(["/api/v1/book?team=finance&values=false"]);
  expect(hrefs().filter((href) => href?.startsWith("/book/areas/"))).toEqual([
    "/book/areas/profit",
    "/book/areas/sales",
  ]);
});

it("lists no area pages while All teams is chosen", async () => {
  await openAt("/book", seedBook);
  const links = hrefs();
  expect(links.filter((href) => href?.startsWith("/book"))).toEqual(["/book"]);
  expect(links).toContain("/pages/book/money");
  expect(links).toContain("/pages/book/names");
});

it("shows the team's areas on Overview before the other guides and areas", async () => {
  chooseTeam("finance");
  await openAt("/book", seedBook);
  const main = document.querySelector("main");
  // The page's own sections, not the Guides tree's beside it.
  const sections = [
    ...(main?.querySelectorAll(".guides-layout-page section[aria-label]") ??
      []),
  ];
  expect(sections.map((each) => each.getAttribute("aria-label"))).toEqual([
    "For Finance",
    "Guides",
    "Other areas",
  ]);
  expect(
    [...(sections[0]?.querySelectorAll("[data-area-card]") ?? [])].map((card) =>
      card.getAttribute("data-area-card"),
    ),
  ).toEqual(["profit", "sales"]);
  expect(
    [...(sections[2]?.querySelectorAll("[data-area-card]") ?? [])].map((card) =>
      card.getAttribute("data-area-card"),
    ),
  ).toEqual(["site"]);
  const start = main?.querySelector("[data-start-guide]");
  expect(start?.textContent).toContain("How the shop makes money");
  expect(start?.textContent).toContain("8 min read");
  expect(sections[1]?.textContent).not.toContain("How the shop makes money");
  const card = main?.querySelector("[data-area-card=profit]");
  expect(card?.textContent).toContain("Profit line");
  expect(card?.textContent).toContain("What is Profit?");
  expect(card?.textContent).toContain("Profit total");
  expect(card?.textContent).toContain("Profit rate");
  expect(card?.textContent).toContain("7 metrics · 3 min read");
  const row = card?.querySelector("[aria-label='Headline metrics'] li");
  expect(row?.className).toContain("grid-cols-[minmax(0,1fr)_auto]");
  expect(row?.querySelector("a")?.className).toContain("truncate");
  const figure = row?.querySelector("[data-guide-value]")?.parentElement;
  expect(figure?.className).toContain("whitespace-nowrap");
  expect(figure?.className).toContain("shrink-0");
  expect(figure?.className).toContain("flex-wrap");
});

it("shows no team section without a chosen team, or when the team has no areas", async () => {
  await openAt("/book", seedBook);
  expect(document.querySelector("section[aria-label^='For ']")).toBeNull();
  expect(
    document.querySelector("section[aria-label=Areas]")?.textContent,
  ).toContain("Site");
  close();
  chooseTeam("finance");
  await openAt("/book", (client) => {
    seedBook(client);
    client.setQueryData(bookQuery("finance").queryKey, {
      ...finance,
      team: { role: "finance", heading: "Finance", areas: [] },
    });
  });
  expect(document.querySelector("section[aria-label^='For ']")).toBeNull();
});

const metric = (name: string, importance: string | null = null) => ({
  dataset: "shop",
  metric: name,
  label: `Label ${name}`,
  summary: `About ${name}`,
  importance,
  ...figure("17", 0),
});
const many = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) =>
    metric(`${prefix}_${String(index)}`, index === 0 ? "critical" : null),
  );

const profit: AreaAnswer = {
  ...area("profit", "Profit"),
  period: PERIOD,
  owner: "finance",
  values_truncated: false,
  plan_metrics: [
    { dataset: "shop", metric: "plan_profit", label: "Plan profit", ...NONE },
    { dataset: "shop", metric: "plan_sales", label: "Plan sales", ...NONE },
  ],
  sum: {
    metric: {
      dataset: "shop",
      metric: "profit_total",
      label: "Profit total",
      ...figure("4321", 0.5),
    },
    terms: [
      { visible: true, label: "Sales", sign: 1 },
      { visible: true, label: "Costs", sign: -1 },
    ],
  },
  tiers: [
    { tier: "north_star", heading: "What it aims at", metrics: many("n", 1) },
    { tier: "driver", heading: "What moves it", metrics: many("d", 8) },
    {
      tier: "guardrail",
      heading: "What must not break",
      metrics: many("g", 5),
    },
    { tier: "diagnostic", heading: "What explains it", metrics: [] },
  ],
};

const tierCount = (tier: string) =>
  document.querySelectorAll(`[data-tier=${tier}] li`).length;

it("shows an area's question, owner, minutes, sum and tiers with six drivers and four of the rest", async () => {
  const { router } = await openAt("/book/areas/profit", (client) => {
    seedBook(client);
    client.setQueryData(areaQuery("profit").queryKey, profit);
  });
  const main = document.querySelector("main");
  expect(main?.querySelector("h1")?.textContent).toBe("Profit");
  expect(main?.textContent).toContain("What is Profit?");
  expect(main?.textContent).toContain(
    "Steered by Finance. 7 metrics, plus 2 plan metrics on the Targets tab.",
  );
  expect(main?.textContent).toContain("3 min read");
  expect(
    [...document.querySelectorAll("h3")].map((each) => each.textContent),
  ).toEqual(["What it aims at", "What moves it", "What must not break"]);
  expect(tierCount("north_star")).toBe(1);
  expect(tierCount("driver")).toBe(6);
  expect(tierCount("guardrail")).toBe(4);
  expect(
    document.querySelector("[data-tier=driver] li a")?.getAttribute("href"),
  ).toBe("/catalog/metrics/shop/d_0");
  expect(
    document.querySelector("[data-tier=driver] li")?.textContent,
  ).toContain("Critical");
  const sum = main?.querySelector("[aria-label='Profit total is a sum']");
  expect(sum?.textContent).toBe(
    "SalesCosts=Profit total4,321↑ 50.0%".replace("Costs", "-Costs"),
  );
  const button = [...document.querySelectorAll("a")].find((link) =>
    link.textContent.startsWith("Show all"),
  );
  expect(button?.textContent).toBe("Show all 14");
  await act(async () => {
    button?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({ show: "all" });
  expect(tierCount("driver")).toBe(8);
  expect(tierCount("guardrail")).toBe(5);
  expect(document.body.textContent).not.toContain("Show all");
});

it("opens a metric in the sheet from an area page", async () => {
  const { router } = await openAt("/book/areas/profit", (client) => {
    seedBook(client);
    client.setQueryData(areaQuery("profit").queryKey, profit);
  });
  const link = document.querySelector<HTMLElement>("[data-tier=driver] li a");
  await act(async () => {
    link?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/book/areas/profit");
  expect(router.state.location.search).toEqual({ metric: "shop.d_0" });
});

it("shows a sum with a term the reader may not see as the parent alone", async () => {
  await openAt("/book/areas/profit", (client) => {
    seedBook(client);
    client.setQueryData(areaQuery("profit").queryKey, {
      ...profit,
      sum: {
        metric: {
          dataset: "shop",
          metric: "profit_total",
          label: "Profit total",
          ...NONE,
        },
        terms: [
          { visible: true, label: "Sales", sign: 1 },
          { visible: false },
          { visible: true, label: "Costs", sign: -1 },
        ],
      },
    });
  });
  const main = document.querySelector("main");
  const section = main?.querySelector(
    "[aria-label='Where it sits in the sum']",
  );
  expect(section?.textContent).toContain("Profit total");
  expect(section?.textContent).toContain("Not visible to you");
  expect(section?.textContent).not.toContain("Sales");
  expect(section?.textContent).not.toContain("Costs");
});

it("shows a not-found state for an unknown or invisible area", async () => {
  await openAt("/book/areas/nowhere", (client) => {
    seedBook(client);
    void client
      .query({
        queryKey: areaQuery("nowhere").queryKey,
        queryFn: () =>
          Promise.reject(new ApiError(404, "not_found", "No such area")),
        retry: false,
      })
      .catch(() => undefined);
  });
  expect(document.querySelector("main h1")?.textContent).toBe("Area not found");
  expect(document.body.textContent).toContain("Open the Metrics Book");
});

it("shows a guide's own reading minutes in its header and no total", async () => {
  await openAt("/pages/book/money", (client) => {
    seedBook(client);
    client.setQueryData(pageQuery("book/money").queryKey, {
      ...PAGE,
      path: "book/money",
      title: "How the shop makes money",
      kind: "guide",
      reading_minutes: 8,
    });
  });
  // One meta line: the minutes, then the period the guide's figures read.
  expect(document.querySelector("[data-reading-time]")?.textContent).toMatch(
    /^8 min read · \S/u,
  );
  expect(document.querySelector("main")?.textContent).not.toContain("11 min");
  // The book's first guide is its start guide.
  expect(document.querySelector("[data-guide-eyebrow]")?.textContent).toBe(
    "Start guide",
  );
});

it("names each headline metric as a link to its sheet, and the period", async () => {
  chooseTeam("finance");
  const { router } = await openAt("/book", seedBook);
  const card = document.querySelector("[data-area-card=profit]");
  const link = card?.querySelector<HTMLElement>(
    "[aria-label='Headline metrics'] li a",
  );
  expect(link?.textContent).toBe("Profit total");
  expect(link?.getAttribute("href")).toBe("/catalog/metrics/shop/profit_total");
  expect(card?.querySelector("[data-headline-value]")).toBeNull();
  expect(document.querySelector("[data-guide-period]")?.textContent).toBe(
    "Last 90 days against last year",
  );
  await act(async () => {
    link?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/book");
  expect(router.state.location.search).toEqual({ metric: "shop.profit_total" });
});

it("ignores a dimension in the address, so the sheet reads the book's own period and values", async () => {
  chooseTeam("finance");
  const metric = { dataset: "shop", metric: "profit_total" };
  await openAt("/book?country=DK&metric=shop.profit_total", (client) => {
    seedBook(client);
    // The clock is fixed once the page opens, as the guide period reads it.
    const unfiltered = guideFilters(
      pageFilters(
        SHELL.filters,
        {},
        { today: TODAY, weekStarts: "monday", shown: [] },
      ),
    );
    client.setQueryData(metricQuery(metric.dataset, metric.metric).queryKey, {
      name: "profit_total",
      label: "Profit total",
      dataset: "shop",
      tags: [],
      format: "#,##0",
    } as unknown as Metric);
    client.setQueryData(tileQuery(metric, unfiltered, null, false).queryKey, {
      data: {
        current: { value: 77, columns: [], rows: [] },
        comparison: null,
        spark: null,
      },
      label: "Profit total",
      format: "#,##0",
      direction: "higher",
      value: 77,
      comparison: null,
      spark: [],
    });
  });
  expect(document.querySelector("[data-sheet-value] strong")?.textContent).toBe(
    "77",
  );
});

/**
 * The cache holds no per-metric query: a disabled query still registers, so
 * one would show here. The rail badge reads its own metric key, which alone is left out.
 */
function expectNoValueQueries(client: QueryClient) {
  const tile = tileQuery(
    { dataset: "d", metric: "m" },
    guideFilters(
      pageFilters(
        SHELL.filters,
        {},
        { today: TODAY, weekStarts: "monday", shown: [] },
      ),
    ),
    null,
    false,
  ).queryKey;
  const metric = metricQuery("d", "m").queryKey;
  // The shell's rail badge reads this one key, so it alone is not the book's own.
  const railBadge = JSON.stringify(valuesMetricQuery("shop.orders").queryKey);
  const prefixes = [tile.slice(0, 2), metric.slice(0, 2), ["guide", "format"]];
  const found = client
    .getQueryCache()
    .findAll()
    .filter(
      ({ queryKey }) =>
        JSON.stringify(queryKey) !== railBadge &&
        prefixes.some((prefix) =>
          prefix.every((part, at) => queryKey[at] === part),
        ),
    );
  expect(found.map(({ queryKey }) => queryKey)).toEqual([]);
}

it("shows the values the book answer carries and asks for no value of its own", async () => {
  chooseTeam("finance");
  const { client } = await openAt("/book", seedBook);
  const card = document.querySelector("[data-area-card=profit]");
  const rows = [
    ...(card?.querySelectorAll("[aria-label='Headline metrics'] li") ?? []),
  ];
  expect(
    rows.map((row) => row.querySelector("[data-guide-value]")?.textContent),
  ).toEqual(["1,200.5", "No value"]);
  const change = rows[0]?.querySelector("[data-guide-change]");
  expect(change?.textContent).toBe("↑ 12.5%");
  expect(change?.getAttribute("data-verdict")).toBe("none");
  expect(rows[1]?.querySelector("[data-guide-change]")).toBeNull();
  expect(document.querySelector("[data-values-truncated]")).toBeNull();
  expectNoValueQueries(client);
});

it("shows the start guide's headline sum with its change, linked to the sheet", async () => {
  await openAt("/book", seedBook);
  const headline = document.querySelector(
    "[data-start-guide] [data-start-headline]",
  );
  expect(headline?.textContent).toContain("Profit total");
  expect(headline?.querySelector("[data-guide-value]")?.textContent).toBe(
    "98,765",
  );
  expect(headline?.querySelector("[data-guide-change]")?.textContent).toBe(
    "↓ 4.0%",
  );
  expect(headline?.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/metrics/shop/profit_total",
  );
});

it("shows no headline on the start guide when the answer has none", async () => {
  await openAt("/book", (client) => {
    seedBook(client);
    client.setQueryData(bookQuery("").queryKey, {
      ...everyone,
      guides: everyone.guides.map((guide) => ({ ...guide, headline: null })),
    });
  });
  expect(document.querySelector("[data-start-guide]")).not.toBeNull();
  expect(document.querySelector("[data-start-headline]")).toBeNull();
});

it("says once that some values were left out when the book answer is truncated", async () => {
  await openAt("/book", (client) => {
    seedBook(client);
    client.setQueryData(bookQuery("").queryKey, {
      ...everyone,
      values_truncated: true,
    });
  });
  expect(document.querySelectorAll("[data-values-truncated]")).toHaveLength(1);
  expect(document.querySelector("[data-values-truncated]")?.textContent).toBe(
    "Some values were left out to keep this page fast.",
  );
});

it("shows an area page's values, plan metric count and truncation note without querying", async () => {
  const { client } = await openAt("/book/areas/profit", (seeded) => {
    seedBook(seeded);
    seeded.setQueryData(areaQuery("profit").queryKey, {
      ...profit,
      values_truncated: true,
    });
  });
  const main = document.querySelector("main");
  expect(main?.textContent).toContain(
    "Steered by Finance. 7 metrics, plus 2 plan metrics on the Targets tab. 3 min read",
  );
  expect(
    main?.querySelector("[data-tier=driver] li [data-guide-value]")
      ?.textContent,
  ).toBe("17");
  expect(
    main
      ?.querySelector("[data-tier=driver] li [data-guide-change]")
      ?.getAttribute("data-verdict"),
  ).toBe("flat");
  expect(
    main?.querySelector(
      "[aria-label='Profit total is a sum'] [data-guide-value]",
    )?.textContent,
  ).toBe("4,321");
  expect(main?.querySelector("[data-guide-period]")?.textContent).toBe(
    "Last 90 days against last year",
  );
  expect(main?.querySelectorAll("[data-values-truncated]")).toHaveLength(1);
  expectNoValueQueries(client);
});

it("leaves the plan metric line out when the area has none", async () => {
  await openAt("/book/areas/profit", (client) => {
    seedBook(client);
    client.setQueryData(areaQuery("profit").queryKey, {
      ...profit,
      plan_metrics: [],
    });
  });
  expect(document.querySelector("main")?.textContent).not.toContain(
    "plan metric",
  );
});

/** The book with its first area's first headline and the start guide's headline replaced. */
function seedReading(
  areaHeadline: Record<string, unknown>,
  startHeadline?: Record<string, unknown>,
) {
  return (client: QueryClient) => {
    seedBook(client);
    const book = structuredClone(everyone);
    const first = book.areas[0];
    if (first === undefined) throw new Error("no area");
    first.headline[0] = { ...first.headline[0], ...areaHeadline } as never;
    if (startHeadline !== undefined && book.guides[0]?.headline)
      Object.assign(book.guides[0].headline, startHeadline);
    client.setQueryData(bookQuery("").queryKey, book);
  };
}

const areaFigure = () =>
  document.querySelector(
    "[data-area-card=profit] [aria-label='Headline metrics'] li",
  );

it("formats a book value with its own number format, cents kept", async () => {
  await openAt(
    "/book",
    seedReading({ format: "[$€]#,##0.00", direction: null }),
  );
  expect(areaFigure()?.querySelector("[data-guide-value]")?.textContent).toBe(
    "€1,200.50",
  );
});

it("falls back to the plain number format when the item has no format", async () => {
  await openAt("/book", seedReading({ format: null, direction: null }));
  expect(areaFigure()?.querySelector("[data-guide-value]")?.textContent).toBe(
    "1,200.5",
  );
});

it.each([
  ["higher_is_better", "better"],
  ["lower_is_better", "worse"],
  ["in_band", "none"],
  ["neutral", "none"],
  [null, "none"],
])("reads a rise of a %s metric as %s", async (direction, verdict) => {
  await openAt("/book", seedReading({ format: null, direction }));
  const change = areaFigure()?.querySelector("[data-guide-change]");
  expect(change?.getAttribute("data-verdict")).toBe(verdict);
});

it("names the start guide's headline by its label", async () => {
  await openAt("/book", seedReading({}, { label: "Profit, all in" }));
  expect(document.querySelector("[data-start-headline] a")?.textContent).toBe(
    "Profit, all in",
  );
});

it("names the start guide's headline by its sentence-cased metric when it has no label", async () => {
  await openAt("/book", seedReading({}, { label: null }));
  expect(document.querySelector("[data-start-headline] a")?.textContent).toBe(
    "Profit total",
  );
});
