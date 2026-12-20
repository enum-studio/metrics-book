import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { treeQuery, type Tree } from "../../../api/catalog";
import { ApiError } from "../../../api/client";
import { pageQuery } from "../../data";
import { close, openAt, PAGE } from "../../test-open";

afterEach(close);
const metric = (name: string, importance: string, extra: string[] = []) => ({
  name,
  label: null,
  dataset: "shop",
  tier: "driver",
  tags: [
    "domain:sales.orders",
    "tier:driver",
    `importance:${importance}`,
    "owner:commercial",
    ...extra,
  ],
  aliases: name === "total_net_sales_excl_vat" ? ["Turnover"] : [],
  summary: `Definition of ${name}`,
});
const METRICS = [
  metric("low_sales", "low"),
  metric("high_sales", "high"),
  {
    ...metric("total_net_sales_excl_vat", "critical"),
    tier: "north_star",
    tags: [
      "domain:sales",
      "tier:north_star",
      "importance:critical",
      "owner:commercial",
    ],
  },
  metric("medium_sales", "medium"),
  metric("sales_component", "critical", ["role:building_block"]),
];
const term = (name: string, group: string | null) => ({
  id: `term:${name}`,
  kind: "term" as const,
  name,
  label: null,
  aliases: [],
  type: null,
  summary: `Meaning of ${name}`,
  defined_in: `terms/${name}.md`,
  model: null,
  diagrams: [],
  group,
  related_metrics: ["shop.total_net_sales_excl_vat"],
});
const TREE = {
  bridge: null,
  domains: [{ name: "sales.orders", metrics: METRICS }],
  datasets: [],
  terms: [
    term("cohort", "customers"),
    term("total", "name_patterns"),
    term("ungrouped", null),
  ],
  truncated: false,
  catalog: { git_sha: "abc", synced_at: "2026-11-24T12:00:00Z" },
} satisfies Tree;
async function show(
  name: string,
  inputs = {},
  tree: Tree | null = TREE,
  status?: number,
  query = "",
) {
  return openAt(`/pages/sales/overview${query}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      areas: [
        {
          name: "sales",
          label: "Sales",
          line: "Orders in",
          question: "What do customers buy?",
          order: 1,
          metrics: [{ dataset: "shop", metric: "high_sales" }],
        },
        { name: "hidden", label: "Hidden", question: "Hidden question" },
      ],
      sections: [{ blocks: [{ [name]: inputs }] }],
    });
    if (tree !== null) client.setQueryData(treeQuery.queryKey, tree);
    else client.removeQueries({ queryKey: treeQuery.queryKey });
    if (status !== undefined)
      client
        .getQueryCache()
        .build(client, { queryKey: treeQuery.queryKey })
        .setState({
          status: "error",
          error: new ApiError(status, "failed", "Cannot read catalog"),
        });
  });
}
const block = (name: string) => document.querySelector(`[data-block=${name}]`);
const names = () =>
  [...document.querySelectorAll(".data-row .data-title")].map(
    (node) => node.textContent,
  );

it("draws area questions, headline metrics and visible counts with catalog links", async () => {
  await show("areas");
  expect(block("areas")?.textContent).toContain("Orders in");
  expect(block("areas")?.textContent).toContain("What do customers buy?");
  expect(block("areas")?.textContent).toContain("Total net sales excl VAT");
  expect(block("areas")?.textContent).toContain("4 metrics");
  expect(block("areas")?.textContent).not.toContain("Hidden");
  expect(
    block("areas")?.querySelector('a[href="/catalog?area=sales"]'),
  ).not.toBeNull();
});
it("restricts the area cards to the block selection", async () => {
  await show("areas", { areas: ["inventory"] });
  expect(block("areas")?.querySelector("[data-empty-state]")).not.toBeNull();
});
const cards = () =>
  [...document.querySelectorAll("[data-metric-card] a")].map(
    (node) => node.textContent,
  );
it("orders area metrics by importance in tier rows, leaves out building blocks and expands then collapses", async () => {
  await show("metrics", { area: "sales", show: 3 });
  expect(cards()).toEqual([
    "Total net sales excl VAT",
    "High sales",
    "Medium sales",
  ]);
  const button = block("metrics")?.querySelector<HTMLButtonElement>(
    "button:not(.space-add):not([data-download])",
  );
  expect(button?.textContent).toBe("Show all 4");
  act(() => {
    button?.click();
  });
  expect(cards()).toEqual([
    "Total net sales excl VAT",
    "High sales",
    "Medium sales",
    "Low sales",
  ]);
  expect(block("metrics")?.textContent).not.toContain("Sales component");
  act(() => {
    button?.click();
  });
  expect(cards()).toHaveLength(3);
});
it("takes show as a block total, filled in tier order", async () => {
  await show("metrics", { area: "sales", show: 1 });
  expect(cards()).toEqual(["Total net sales excl VAT"]);
});
it("groups terms and links their related metrics", async () => {
  await show("glossary");
  expect(
    [...(block("glossary")?.querySelectorAll("h3") ?? [])].map(
      (node) => node.textContent,
    ),
  ).toEqual(["Customers", "Name patterns", "Other terms"]);
  expect(
    block("glossary")?.querySelector(
      'a[href="/catalog/metrics/shop/total_net_sales_excl_vat"]',
    ),
  ).not.toBeNull();
});
it("links a related metric in its dataset when another dataset has the same name", async () => {
  await show(
    "glossary",
    {},
    {
      ...TREE,
      domains: [
        {
          name: "sales",
          metrics: [
            metric("total_net_sales_excl_vat", "critical"),
            {
              ...metric("total_net_sales_excl_vat", "critical"),
              dataset: "other_shop",
            },
          ],
        },
      ],
      terms: [term("total", "name_patterns")],
    },
  );
  const links = block("glossary")?.querySelectorAll(
    'a[href^="/catalog/metrics/"]',
  );
  expect([...(links ?? [])].map((link) => link.getAttribute("href"))).toEqual([
    "/catalog/metrics/shop/total_net_sales_excl_vat",
  ]);
});
it("keeps a metric with an unfamiliar tier in its area under Other metrics", async () => {
  await show(
    "metrics",
    { area: "sales" },
    {
      ...TREE,
      domains: [
        {
          name: "sales",
          metrics: [
            { ...metric("low_sales", "low"), tier: "supporting_signal" },
          ],
        },
      ],
    },
  );
  expect(
    [...document.querySelectorAll("[data-tier-row]")].map((row) =>
      row.getAttribute("data-tier-row"),
    ),
  ).toEqual(["Other metrics"]);
  expect(cards()).toEqual(["Low sales"]);
});
it.each(["metric_list"])(
  "reads an unfamiliar tier as words in %s",
  async (blockName) => {
    await show(
      blockName,
      { area: "sales" },
      {
        ...TREE,
        domains: [
          {
            name: "sales",
            metrics: [
              { ...metric("low_sales", "low"), tier: "supporting_signal" },
            ],
          },
        ],
      },
    );
    expect(
      block(blockName)?.querySelector('td[data-label="Tier"]')?.textContent,
    ).toBe("Supporting signal");
  },
);
it("selects one glossary group", async () => {
  await show("glossary", { group: "customers" });
  expect(block("glossary")?.textContent).toContain("Cohort");
  expect(block("glossary")?.textContent).not.toContain("Ungrouped");
});
it("explains name parts in order with a project metric and name-pattern terms", async () => {
  await show("naming");
  expect(
    [...(block("naming")?.querySelectorAll("[data-name-part]") ?? [])].map(
      (node) => node.textContent,
    ),
  ).toEqual(["Kind", "Subject", "Qualifier", "VAT basis", "Currency"]);
  expect(
    [...(block("naming")?.querySelectorAll("[data-name-value]") ?? [])].map(
      (node) => node.textContent,
    ),
  ).toEqual([
    "total",
    "net_sales",
    "Not used",
    "excl_vat",
    "From format and description",
  ]);
  expect(block("naming")?.textContent).toContain("total_net_sales_excl_vat");
  expect(block("naming")?.textContent).toContain("Name patterns");
  expect(block("naming")?.textContent).not.toContain("Cohort");
});
it("keeps building blocks with their definition and metadata in the full metric list", async () => {
  await show("metric_list", { show: 10 });
  expect(names()).toHaveLength(5);
  expect(block("metric_list")?.textContent).toContain(
    "Definition of sales_component",
  );
  expect(block("metric_list")?.textContent).toContain("Building block");
  expect(block("metric_list")?.textContent).toContain("Commercial");
  expect(block("metric_list")?.textContent).toContain("Critical");
  expect(block("metric_list")?.textContent).toContain("Sales");
});
it.each(["Turnover", "total_net_sales_excl_vat", "Total net sales"])(
  "searches metrics by %s",
  async (search) => {
    const { router } = await show("metric_list");
    const input = block("metric_list")?.querySelector("input");
    await act(async () => {
      if (!(input instanceof HTMLInputElement))
        throw new Error("Search input missing");
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(input, search);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await router.load();
    });
    expect(router.state.location.search.metric_search).toBe(search);
    expect(names()).toEqual(["Total net sales excl VAT"]);
  },
);
it("can hide search", async () => {
  await show("metric_list");
  expect(block("metric_list")?.querySelector("input")).not.toBeNull();
  close();
  await show("metric_list", { search: false });
  expect(block("metric_list")?.querySelector("input")).toBeNull();
});
it.each(["glossary", "metric_list"])(
  "provides the shared card title and field labels for %s",
  async (name) => {
    await show(name, { area: "sales" });
    expect(
      block(name)?.querySelector(".data-table .data-row .data-title"),
    ).not.toBeNull();
    expect(block(name)?.querySelector("td[data-label]")).not.toBeNull();
  },
);
it.each(["areas", "metrics", "glossary", "metric_list", "naming"])(
  "%s handles loading, refusal, failure and empty",
  async (name) => {
    await show(name, {}, null);
    expect(block(name)?.querySelector("[data-loading]")).not.toBeNull();
    close();
    await show(name, {}, null, 403);
    expect(block(name)?.querySelector("[data-refusal]")).not.toBeNull();
    close();
    await show(name, {}, null, 500);
    expect(
      block(name)?.querySelector("[data-block-unavailable]"),
    ).not.toBeNull();
    close();
    await show(name, {}, { ...TREE, domains: [], terms: [] });
    expect(block(name)?.querySelector("[data-empty-state]")).not.toBeNull();
  },
);

it("restores a metric search from the page address", async () => {
  await show("metric_list", {}, TREE, undefined, "?metric_search=Turnover");
  expect(names()).toEqual(["Total net sales excl VAT"]);
});

it("uses an area's reading order to break importance ties while keeping critical metrics first", async () => {
  await show(
    "metrics",
    { area: "sales", show: 3 },
    {
      ...TREE,
      domains: [
        {
          name: "sales.orders",
          metrics: [...METRICS, metric("alpha_sales", "high")],
        },
      ],
    },
  );
  expect(cards()).toEqual([
    "Total net sales excl VAT",
    "High sales",
    "Alpha sales",
  ]);
});

it("shares one catalog tree query across 200 glossary terms without term reads", async () => {
  const { client } = await show(
    "glossary",
    {},
    {
      ...TREE,
      terms: Array.from({ length: 200 }, (_, index) =>
        term(`term_${String(index)}`, "customers"),
      ),
    },
  );
  expect(
    client
      .getQueryCache()
      .findAll({ queryKey: ["catalog", "tree"] })
      .map((query) => query.queryKey),
  ).toEqual([treeQuery.queryKey]);
  expect(
    client.getQueryCache().findAll({ queryKey: ["catalog", "term"] }),
  ).toHaveLength(0);
  expect(block("glossary")?.querySelectorAll(".data-row")).toHaveLength(200);
});

it("limits the full metric list and expands then collapses it", async () => {
  await show("metric_list", { show: 2 });
  expect(names()).toHaveLength(2);
  const button = block("metric_list")?.querySelector<HTMLButtonElement>(
    "button:not(.space-add):not([data-download])",
  );
  expect(button?.textContent).toBe("Show all 5");
  act(() => button?.click());
  expect(names()).toHaveLength(5);
  act(() => button?.click());
  expect(names()).toHaveLength(2);
});
it("shows three metrics by default", async () => {
  await show("metric_list");
  expect(names()).toHaveLength(3);
  expect(
    block("metric_list")?.querySelector<HTMLButtonElement>(
      "button:not(.space-add):not([data-download])",
    )?.textContent,
  ).toBe("Show all 5");
});
it("draws name patterns once when naming and glossary share a page", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ glossary: {} }, { naming: {} }] }],
    });
    client.setQueryData(treeQuery.queryKey, TREE);
  });
  expect(block("naming")?.textContent).toContain("Name patterns");
  expect(block("glossary")?.textContent).not.toContain("Name patterns");
});
it("sorts related metric links and expands the five-link preview", async () => {
  const metrics = [
    "golf",
    "foxtrot",
    "echo",
    "delta",
    "charlie",
    "bravo",
    "alpha",
  ].map((name) => metric(name, "high"));
  await show(
    "glossary",
    {},
    {
      ...TREE,
      domains: [{ name: "sales", metrics }],
      terms: [
        {
          ...term("cancelled_order", "orders"),
          related_metrics: metrics.map((entry) => `shop.${entry.name}`),
        },
      ],
    },
  );
  const links = () =>
    [
      ...(block("glossary")?.querySelectorAll('a[href^="/catalog/metrics/"]') ??
        []),
    ].map((node) => node.textContent);
  expect(links()).toEqual(["Alpha", "Bravo", "Charlie", "Delta", "Echo"]);
  const button = block("glossary")?.querySelector<HTMLButtonElement>(
    "button:not(.space-add):not([data-download])",
  );
  expect(button?.textContent).toBe("and 2 more");
  act(() => button?.click());
  expect(links()).toEqual([
    "Alpha",
    "Bravo",
    "Charlie",
    "Delta",
    "Echo",
    "Foxtrot",
    "Golf",
  ]);
  act(() => button?.click());
  expect(links()).toHaveLength(5);
});
it("keeps Other terms last and uses label headings within the glossary", async () => {
  await show(
    "glossary",
    {},
    { ...TREE, terms: [...TREE.terms, term("zebra", "zoology")] },
  );
  const headings = [...(block("glossary")?.querySelectorAll("h3") ?? [])];
  expect(headings.at(-1)?.textContent).toBe("Other terms");
  expect(
    headings.every((heading) => heading.classList.contains("text-label")),
  ).toBe(true);
});
it("reads area titles before their line and question, without an empty headline band", async () => {
  await show(
    "areas",
    {},
    {
      ...TREE,
      domains: TREE.domains.map((domain) => ({
        ...domain,
        metrics: domain.metrics.map((entry) => ({ ...entry, tier: "driver" })),
      })),
    },
  );
  const card = block("areas")?.querySelector("article");
  expect(
    [...(card?.children ?? [])].slice(0, 3).map((node) => node.textContent),
  ).toEqual(["Sales", "Orders in", "What do customers buy?"]);
  expect(card?.querySelector("h3")?.classList.contains("font-semibold")).toBe(
    true,
  );
  expect(card?.querySelector("ul")).toBeNull();
  expect(card?.parentElement?.classList.contains("md:grid-cols-2")).toBe(true);
});
it("lays an area's tier rows out as cards that stay one column on a phone", async () => {
  await show("metrics", { area: "sales" });
  expect(block("metrics")?.querySelector("table")).toBeNull();
  const grid =
    block("metrics")?.querySelector("[data-metric-card]")?.parentElement;
  expect(grid?.classList.contains("md:grid-cols-2")).toBe(true);
  expect(grid?.classList.contains("grid-cols-1")).toBe(false);
});
it("puts the example key on a separate line and uses prose type for explanations", async () => {
  await show("naming");
  expect(
    block("naming")?.querySelector("code")?.classList.contains("block"),
  ).toBe(true);
  const values = [
    ...(block("naming")?.querySelectorAll("[data-name-value]") ?? []),
  ];
  const prose = values.filter((value) =>
    ["Not used", "From format and description"].includes(value.textContent),
  );
  expect(prose).toHaveLength(2);
  expect(prose.every((value) => !value.classList.contains("font-mono"))).toBe(
    true,
  );
});
