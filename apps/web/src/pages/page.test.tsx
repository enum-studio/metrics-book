import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { type Tree, treeQuery } from "../api/catalog";
import { ApiError } from "../api/client";
import { brandQuery, type Brand } from "../shell/brand";
import { tileQuery } from "./blocks/data";
import { pageQuery, type Page } from "./data";
import { pageFilters } from "./filters";
import { close, openAt, PAGE, seedRead, SHELL, TODAY } from "./test-open";
import { FILL_LAYOUT } from "./test-layouts";

afterEach(close);

it("leaves a guide's buttons their words and usage chip on a phone, where a dashboard's are icons", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: 375 < Number(/width < (\d+)px/u.exec(query)?.[1]),
  }));
  const drawn = async (kind: Page["kind"]) => {
    await openAt("/pages/sales/overview", (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        kind,
        exports: ["pdf"],
      });
    });
    const actions = document.querySelector(".page-actions, .filter-actions");
    const said = ["data-labels", "data-counts"].map((name) =>
      actions?.getAttribute(name),
    );
    close();
    return said;
  };
  expect(await drawn("dashboard")).toEqual(["icons", "hidden"]);
  expect(await drawn("guide")).toEqual([null, null]);
});

it("says a missing or hidden page was not found, with a way on, not a reload", async () => {
  await openAt("/pages/sales/missing", (client) => {
    void client
      .query({
        queryKey: pageQuery("sales/missing").queryKey,
        queryFn: () => Promise.reject(new ApiError(404, "not_found", "No")),
        retry: false,
      })
      .catch(() => undefined);
  });
  expect(document.querySelector("h1")?.textContent).toBe("Page not found");
  expect(document.querySelector("main")?.textContent).not.toContain(
    "Something went wrong",
  );
  expect(document.querySelector("main a[href='/catalog']")?.textContent).toBe(
    "Open the catalog",
  );
});

it("puts dashboard filters, with the page's actions on their row, before the title and named sections", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      exports: ["pdf"],
    });
  });
  const main = document.querySelector("main");
  expect(
    [
      ...(main?.querySelectorAll(
        "h1, [data-export-menu], fieldset, .mb-section-title, .section-title",
      ) ?? []),
    ].map((each) =>
      each.tagName === "FIELDSET"
        ? each.querySelector("legend")?.textContent
        : each.textContent,
    ),
  ).toEqual([
    "Filters",
    "Download PDF",
    "Sales overview",
    "Trend",
    "Questions",
  ]);
});

it("keeps Save, usage, alert and export at the end of the filters' row, and none of them under the heading", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      exports: ["pdf"],
      data_freshness: {
        complete: true,
        transformed_at: null,
        inputs: [
          {
            node_id: "dlt_source:shop.orders",
            label: "Orders",
            loaded_at: "2026-11-24T10:00:00Z",
            source_updated_at: "2026-11-24T09:30:00Z",
            behind: true,
          },
        ],
      },
    });
  });
  const bar = document.querySelector("fieldset");
  const end = bar?.querySelector("[data-filter-end]");
  // The filters come first on the row; its end holds freshness, then the actions.
  expect(bar?.firstElementChild?.tagName).toBe("LEGEND");
  expect(end).toBe(bar?.lastElementChild);
  // The actions stand in the strip's own boxes, which take no part from 640.
  expect(end?.children).toHaveLength(2);
  expect(
    [...(end?.querySelectorAll(".fresh, .filter-actions") ?? [])].map(
      (each) => each.className.split(" ")[0],
    ),
  ).toEqual(["fresh", "filter-actions"]);
  const actions = end?.querySelector(".filter-actions");
  expect(actions?.querySelector("[data-export-menu]")).not.toBeNull();
  expect(actions?.querySelector("[data-resource-meta]")).not.toBeNull();
  // The heading's own row has no buttons left: one row, not two.
  const head = document.querySelector("[data-dashboard-heading]");
  expect(
    head?.querySelector(
      ".page-actions, [data-export-menu], [data-resource-meta]",
    ),
  ).toBeNull();
});

it("draws a dashboard with no filters as a row of its actions alone", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filters: [],
      exports: ["pdf"],
    });
  });
  const bar = document.querySelector("fieldset");
  expect(
    bar?.querySelector(".filter-actions [data-export-menu]"),
  ).not.toBeNull();
  expect(bar?.querySelector(".chip")).toBeNull();
});

it("keeps an ordinary page's buttons beside its title", async () => {
  await openAt("/pages/guides/how", (client) => {
    client.setQueryData(pageQuery("guides/how").queryKey, {
      ...PAGE,
      path: "guides/how",
      title: "How it works",
      kind: "guide",
      filters: [],
      exports: ["pdf"],
    });
  });
  expect(document.querySelector(".filter-actions")).toBeNull();
  expect(
    document.querySelector("header [data-export-menu], .page-actions"),
  ).not.toBeNull();
});

const APP: Page = {
  ...PAGE,
  layout: "fill",
  layout_definition: FILL_LAYOUT,
  subtitle: "Every product.",
  exports: ["pdf"],
  sections: [{ blocks: [{ prose: { text: "The app" } }] }],
};

it("puts everything of an app's page in one bar over it", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, APP);
  });
  const bar = document.querySelector(".fill-page > .fill-bar");
  for (const each of ["h1", "fieldset", "[data-export-menu]"])
    expect(bar?.querySelector(each)).not.toBeNull();
  // The bar is the app's own: its buttons stay beside its title.
  expect(bar?.querySelector("fieldset [data-export-menu]")).toBeNull();
  expect(document.querySelector(".filter-actions")).toBeNull();
  expect(
    bar?.nextElementSibling?.querySelectorAll("[data-block]"),
  ).toHaveLength(1);
  expect(bar?.nextElementSibling?.nextElementSibling).toBeNull();
  // What an ordinary page writes out opens from the bar instead.
  const main = document.querySelector("main");
  expect(main?.querySelector(".page-note")).toBeNull();
  expect(bar?.querySelector(".hint-button")).not.toBeNull();
  expect(bar?.querySelector("[data-questions-button]")).not.toBeNull();
  expect(main?.querySelector("[data-questions-section]")).toBeNull();
});

it("draws an app's page as an ordinary page where no window is to fill", async () => {
  await openAt("/pages/sales/overview?export=pdf", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, APP);
  });
  expect(document.querySelector(".fill-page")).toBeNull();
  expect(document.querySelector(".page-note")?.textContent).toBe(
    "Every product.",
  );
});

it("offers only catalog-visible Page metrics for an alert", async () => {
  // The strip's closed menu takes no part from 640, as dashboard.css says. Without
  // it nothing in there can take the focus.
  const style = document.createElement("style");
  style.textContent = "[data-strip-menu]:not([open]) { display: contents }";
  document.head.append(style);
  onTestFinished(() => {
    style.remove();
  });
  const catalog: Tree = {
    bridge: null,
    domains: [
      {
        name: "sales",
        metrics: [
          { name: "orders", dataset: "shop", label: "Orders", tier: null },
          { name: "revenue", dataset: "shop", label: "Revenue", tier: null },
          {
            name: "unrelated",
            dataset: "shop",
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
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(treeQuery.queryKey, catalog);
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [
        {
          blocks: [
            {
              kpi_tiles: {
                metrics: [
                  { dataset: "shop", metric: "orders" },
                  { dataset: "private", metric: "hidden" },
                ],
              },
            },
            {
              table: {
                columns: [
                  { dataset: "shop", metric: "orders" },
                  { dataset: "shop", metric: "revenue" },
                ],
              },
            },
          ],
        },
      ],
    });
  });
  const trigger = document.querySelector<HTMLButtonElement>(
    "[data-metric-alert-action] button",
  );
  expect(trigger?.textContent).toContain("Set up alert");
  act(() => trigger?.click());
  const choices = document.querySelector('[aria-label="Metrics in this page"]');
  expect(
    [...(choices?.querySelectorAll("a") ?? [])].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([
    "/settings/alerts?metric=shop.orders#draft-alert",
    "/settings/alerts?metric=shop.revenue#draft-alert",
  ]);
  act(() => {
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(trigger?.getAttribute("aria-expanded")).toBe("false");

  act(() => trigger?.click());
  const metric = document.querySelector<HTMLAnchorElement>(
    '[aria-label="Metrics in this page"] a',
  );
  const outside = document.querySelector<HTMLElement>("main");
  if (!outside) throw new Error("Missing Page main landmark");
  outside.tabIndex = -1;
  act(() => {
    metric?.focus();
  });
  expect(document.activeElement).toBe(metric);
  act(() => {
    outside.focus();
  });
  expect(trigger?.getAttribute("aria-expanded")).toBe("false");
});

it("omits the alert action on a Page with no referenced metrics", async () => {
  await openAt("/pages/sales/overview");
  expect(document.querySelector("[data-metric-alert-action]")).toBeNull();
});

const withSections = (
  sections: Page["sections"],
  parameter: Page["parameter"] = null,
): Page => ({ ...PAGE, parameter, sections });

const seedPage = (page: Page) => (client: QueryClient) => {
  client.setQueryData(pageQuery(PAGE.path).queryKey, page);
};

const classesOf = (name: string) =>
  document.querySelector(`[data-block=${name}]`)?.className.split(" ") ?? [];

it("draws the sections in file order, each title above its blocks", async () => {
  await openAt(
    "/pages/sales/overview",
    seedPage(
      withSections([
        { title: "First", blocks: [{ sparkles: {} }] },
        { title: "Second", blocks: [{ glitter: {} }] },
      ]),
    ),
  );
  const sections = [...document.querySelectorAll(".block-stack > section")];
  expect(
    sections.map(
      (each) => each.querySelector(".mb-section-title")?.textContent,
    ),
  ).toEqual(["First", "Second"]);
  expect(
    sections[1]?.querySelector("[data-block]")?.getAttribute("data-block"),
  ).toBe("glitter");
});

it("collapses and reopens a named report section independently", async () => {
  await openAt(
    "/pages/sales/overview",
    seedPage(
      withSections([
        { title: "Revenue", blocks: [{ sparkles: {} }] },
        { title: "Costs", blocks: [{ glitter: {} }] },
      ]),
    ),
  );
  const [revenue, costs] = document.querySelectorAll<HTMLButtonElement>(
    ".report-section-toggle",
  );
  if (!revenue || !costs) throw new Error("Missing report headings");
  const panel = document.getElementById(
    revenue.getAttribute("aria-controls") ?? "",
  );
  act(() => {
    revenue.click();
  });
  expect(revenue.getAttribute("aria-expanded")).toBe("false");
  expect(panel?.hidden).toBe(true);
  expect(costs.getAttribute("aria-expanded")).toBe("true");
  act(() => {
    revenue.click();
  });
  expect(panel?.hidden).toBe(false);
});

it("draws titles as the kit's section title, numbered as the look says", async () => {
  for (const numbered of [true, false]) {
    await openAt("/pages/sales/overview", (client) => {
      seedPage(withSections([{ title: "First", blocks: [] }]))(client);
      const brand = client.getQueryData<Brand>(brandQuery.queryKey);
      if (brand === undefined) throw new Error("No brand");
      client.setQueryData(brandQuery.queryKey, {
        ...brand,
        components: {
          ...brand.components,
          section_titles: { ...brand.components.section_titles, numbered },
        },
      });
    });
    const title = document.querySelector(".block-stack h2.mb-section-title");
    expect(title?.textContent).toBe("First");
    expect(title?.getAttribute("data-numbered")).toBe(String(numbered));
    close();
  }
});

it("lays blocks out by width on a wide screen and stacks every block below 1024 px", async () => {
  await openAt(
    "/pages/sales/overview",
    seedPage(
      withSections([
        {
          blocks: [
            { a: { width: "half" } },
            { b: { width: "third" } },
            { c: {} },
          ],
        },
      ]),
    ),
  );
  expect(classesOf("a")).toContain("lg:col-span-3");
  expect(classesOf("b")).toContain("lg:col-span-2");
  expect(classesOf("c")).toContain("lg:col-span-6");
  for (const name of ["a", "b", "c"])
    expect(classesOf(name)).toContain("col-span-1");
  expect(
    document.querySelector("[data-block=a]")?.getAttribute("data-width"),
  ).toBe("half");
});

it("puts consecutive full-width native KPI blocks on one grid and keeps other blocks in place", async () => {
  const metric = { dataset: "shop", metric: "orders" };
  const kpi = { metrics: [metric] };
  await openAt(
    "/pages/sales/overview",
    seedPage(
      withSections([
        {
          title: "Sales",
          blocks: [
            { kpi_tiles: kpi },
            { kpi_tiles: { ...kpi, query_together: true } },
            { kpi_tiles: { ...kpi, width: "half" } },
            { kpi_tiles: kpi },
            { kpi_tiles: { ...kpi, draw: "custom_chart" } },
            { kpi_tiles: kpi },
          ],
        },
        { title: "Stock", blocks: [{ kpi_tiles: kpi }] },
      ]),
    ),
  );

  const grid = document.querySelector(".block-stack > section > .grid");
  const rows = [...(grid?.children ?? [])];
  expect(rows).toHaveLength(5);
  expect(rows[0]?.querySelectorAll("[data-block=kpi_tiles]")).toHaveLength(2);
  expect(rows[1]?.getAttribute("data-width")).toBe("half");
  expect(rows[2]?.querySelectorAll("[data-block=kpi_tiles]")).toHaveLength(1);
  expect(rows[3]?.getAttribute("data-block")).toBe("kpi_tiles");
  expect(rows[4]?.querySelectorAll("[data-block=kpi_tiles]")).toHaveLength(1);
  expect(document.querySelectorAll(".dashboard-metrics")).toHaveLength(4);
  // The drawing over tiles is marked, so the page gives it a card (dashboard.css).
  expect(
    rows.map(
      (row) =>
        row.matches("[data-drawing]") ||
        row.querySelector("[data-drawing]") !== null,
    ),
  ).toEqual([false, false, false, true, false]);
});

it("shows a quiet panel naming a block that is not drawn yet, not an error", async () => {
  await openAt(
    "/pages/sales/overview",
    seedPage(withSections([{ blocks: [{ unimplemented_block: {} }] }])),
  );
  expect(document.querySelector("[data-not-drawn]")?.textContent).toBe(
    "The Unimplemented block block is not drawn yet.",
  );
  expect(document.querySelector("[role=alert]")).toBeNull();
});

const PARTNER = {
  name: "partner",
  dimension: "partners.partner",
  value: "acme",
};

it("gives an entity page its entity for a title, with the page above it", async () => {
  await openAt(
    "/pages/sales/overview",
    seedPage(withSections([{ blocks: [] }], PARTNER)),
  );
  const title = document.querySelector("h1");
  // Without a name to read, the key reads as a value name; its title keeps it.
  expect([title?.textContent, title?.title]).toEqual(["Acme", "acme"]);
  expect(document.querySelector(".page-crumb")?.textContent).toBe(PAGE.title);
  expect(
    document
      .querySelector("h1")
      ?.closest("header")
      ?.classList.contains("page-head"),
  ).toBe(true);
  expect(
    document
      .querySelector(".block-stack .grid")
      ?.classList.contains("gap-(--density-gap)"),
  ).toBe(true);
});

it("reads the page for its entity: a tile reads its part of that entity's read", async () => {
  const ref = { metric: "orders", dataset: "shop" };
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  await openAt("/pages/sales/overview", (client) => {
    seedPage(
      withSections([{ blocks: [{ kpi_tiles: { metrics: [ref] } }] }], PARTNER),
    )(client);
    const part = seedRead(client, { parameter: PARTNER.value });
    client.setQueryData(
      tileQuery(ref, filters, PARTNER, false, undefined, part("0.0", "tile:0"))
        .queryKey,
      {
        label: "Orders",
        format: null,
        direction: null,
        value: 7,
        data: {
          current: { value: 7, columns: [], rows: [["7"]] },
          comparison: null,
          spark: null,
        },
        comparison: null,
        spark: [],
      },
    );
  });
  expect(document.querySelector("[data-kpi-value]")?.textContent).toBe("7");
});

const FAMILY = {
  title: "Profit",
  tabs: [
    { path: "sales/overview", tab: "Overview" },
    { path: "sales/overview/by-market", tab: "By market" },
  ],
};

it("holds a page's sub page tabs in the heading's row, after the title", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      family: FAMILY,
    });
  });
  const head = document.querySelector("[data-dashboard-heading]");
  expect(head?.querySelector("h1")?.textContent).toBe("Profit");
  const tabs = head?.querySelector("nav.tabs");
  expect(
    [...(tabs?.querySelectorAll("a") ?? [])].map((each) => each.textContent),
  ).toEqual(["Overview", "By market"]);
  // The title leads and the tabs follow it, in the one header.
  expect(head?.firstElementChild?.contains(head.querySelector("h1"))).toBe(
    true,
  );
  expect(head?.lastElementChild).toBe(tabs);
  // Not a second row under the header.
  expect(head?.nextElementSibling?.matches("nav.tabs")).toBe(false);
});

it("draws a page without sub pages with no tab row at all", async () => {
  await openAt("/pages/sales/overview");
  expect(document.querySelector("nav.tabs")).toBeNull();
  expect(
    document.querySelector("[data-dashboard-heading]")?.children,
  ).toHaveLength(1);
});
