import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { treeQuery, type Tree } from "../../../api/catalog";
import { api } from "../../../api/client";
import { metricId } from "../../../catalog/metric/identity";
import { metricQuery } from "../../../catalog/metric/queries";
import { meQuery } from "../../../shell/theme";
import { PreviewIdentity } from "../../preview-context";
import { pageFilters } from "../../filters";
import MetricCard, { MetricCardContent, type CardMetric } from "./metric-card";
import { EquationContent } from "../equation/equation";
import { GlossaryTerms } from "../glossary";

let root: Root;
afterEach(() => {
  act(() => {
    root.unmount();
  });
  document.body.replaceChildren();
});
async function show(content: ReactNode) {
  // A test's own client, inside `content`, is the nearer one.
  const client = new QueryClient();
  client.setQueryData(treeQuery.queryKey, tree);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <QueryClientProvider client={client}>{content}</QueryClientProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(<RouterProvider router={router} />);
    await router.load();
  });
  // The Markdown renderer loads on demand (#345): wait for the card to draw.
  await expect.poll(() => document.querySelector("[data-loading]")).toBeNull();
}
const names = "sales orders costs returns profit visits items buyers".split(
  " ",
);
const tree: Tree = {
  bridge: null,
  domains: [
    {
      name: "sales",
      metrics: names.map((name) => ({
        name,
        label: name.toUpperCase(),
        dataset: "shop",
        tier: null,
      })),
    },
  ],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-11-24T00:00:00Z" },
};
const ownership = {
  owner_team: "commercial",
  owner: null,
  follower_count: 0,
  following: false,
  can_assign: false,
};
const metric: CardMetric = {
  name: "sales",
  label: "Sales",
  summary: "What customers paid for items.",
  tags: ["owner:commercial"],
  question: "Compare demand.",
  formula: "[[sales]] / [[orders]]",
  documentation: {
    Decision: "Choose a range.",
    "Left out": "VAT, shipping.",
    "Watch out": "Refunds arrive later.",
    "When it moves":
      "Check the price.\n- [[orders]]: same way, more of them sell more",
    "Read it by": "Country",
    "Also called": "Revenue",
  },
  use_instead: [
    {
      metric: "orders",
      dataset: "shop",
      label: "Orders",
      reason: "how many purchases",
    },
  ],
  who_may_see: "Everyone signed in",
  moves_with: names.slice(1).map((name, index) => ({
    metric: name,
    dataset: "shop",
    label: name.toUpperCase(),
    importance: index === 6 ? "critical" : index === 0 ? "high" : "low",
    direction: "same way",
    reason: "Changes demand.",
  })),
};
it.each(["/", "divided by"])(
  "draws every filled field in reading order and typesets %s",
  async (operator) => {
    await show(
      <MetricCardContent
        metric={{ ...metric, formula: `[[sales]] ${operator} [[orders]].` }}
        tree={tree}
        dataset="shop"
        show={6}
        owners={ownership}
      />,
    );
    // What it is, how it is counted, what it is for, what to read instead,
    // what moves with it, then the reference facts.
    expect(
      document.querySelector("article h3 + [data-card-summary]")?.textContent,
    ).toBe("What customers paid for items.");
    expect(
      [...document.querySelectorAll("h4, h5, dt")].map(
        (node) => node.textContent,
      ),
    ).toEqual([
      "How it is counted",
      "Watch out",
      "Using it",
      "The question it answers",
      "What it helps decide",
      "When it moves",
      "Looking for another number?",
      "Moves with it",
      "Read it by",
      "Also called",
    ]);
    expect(
      document.querySelector("[data-card-watch-out]")?.textContent,
    ).toContain("Refunds arrive later.");
    expect(document.querySelector("[data-card-left-out]")?.textContent).toBe(
      "Left out: VAT, shipping.",
    );
    const instead = document.querySelector("[data-card-instead]");
    expect(instead?.querySelector("a")?.getAttribute("href")).toBe(
      "/catalog/metrics/shop/orders",
    );
    expect(instead?.textContent).toContain("How many purchases");
    expect(
      document.querySelector("article")?.lastElementChild?.textContent,
    ).toBe("Owner: Commercial · Who may see it: Everyone signed in");
    expect(document.querySelector("[data-fraction]")).not.toBeNull();
    expect(
      document.querySelector("[data-denominator] a")?.getAttribute("href"),
    ).toBe("/catalog/metrics/shop/orders");
    expect(document.body.textContent).toContain("Commercial");
    expect(document.body.textContent).toContain("Choose a range.");
  },
);
it("omits empty fields and leaves a rule in words as written", async () => {
  await show(
    <MetricCardContent
      metric={{
        ...metric,
        documentation: {},
        tags: [],
        question: null,
        use_instead: [],
        who_may_see: null,
        moves_with: [],
        formula: "Count [[orders]] where the order is paid.",
      }}
      tree={tree}
      dataset="shop"
      show={6}
      owners={{ ...ownership, owner_team: null }}
    />,
  );
  expect(
    [...document.querySelectorAll("h4, h5, dt")].map(
      (node) => node.textContent,
    ),
  ).toEqual(["How it is counted"]);
  expect(document.querySelector("[data-card-reference]")).toBeNull();
  expect(document.querySelector("[data-card-meta]")).toBeNull();
  expect(document.querySelector("[data-fraction]")).toBeNull();
  expect(document.body.textContent).toContain(
    "Count ORDERS where the order is paid.",
  );
});
it("reads a bare metric name as its label and links it", async () => {
  await show(
    <MetricCardContent
      metric={{
        ...metric,
        documentation: {
          "Watch out": "Refunds by payment day; use returns_paid.",
        },
      }}
      tree={{
        ...tree,
        domains: [
          {
            name: "sales",
            metrics: [
              ...(tree.domains[0]?.metrics ?? []),
              {
                name: "returns_paid",
                label: "Returns paid",
                dataset: "shop",
                tier: null,
              },
            ],
          },
        ],
      }}
      dataset="shop"
      show={6}
      owners={ownership}
    />,
  );
  const usage = document.querySelector("[data-card-group='counted']");
  expect(usage?.textContent).toContain("use Returns paid.");
  expect(usage?.textContent).not.toContain("returns_paid");
  expect(
    usage?.querySelector('a[href="/catalog/metrics/shop/returns_paid"]'),
  ).not.toBeNull();
});
it("keeps a word with an underscore that names no metric as written", async () => {
  await show(
    <MetricCardContent
      metric={{
        ...metric,
        documentation: { "Watch out": "Filtering on order_status." },
      }}
      tree={tree}
      dataset="shop"
      show={6}
      owners={ownership}
    />,
  );
  expect(
    document.querySelector("[data-card-group='counted']")?.textContent,
  ).toContain("Filtering on order_status.");
});
it("orders moves by importance, shows six, and reveals the rest", async () => {
  await show(
    <MetricCardContent
      metric={metric}
      tree={tree}
      dataset="shop"
      show={6}
      owners={ownership}
    />,
  );
  const links = () =>
    [...document.querySelectorAll("[data-moves-with] li a")].map(
      (node) => node.textContent,
    );
  expect(links()).toHaveLength(6);
  expect(links().slice(0, 2)).toEqual(["BUYERS", "ORDERS"]);
  const button = document.querySelector("button");
  expect(button?.textContent).toContain("Show all");
  act(() => {
    button?.click();
  });
  expect(links()).toHaveLength(7);
});
it("honours the moves_with count", async () => {
  await show(
    <MetricCardContent
      metric={metric}
      tree={tree}
      dataset="shop"
      show={2}
      owners={ownership}
    />,
  );
  expect(document.querySelectorAll("[data-moves-with] li")).toHaveLength(2);
});
it("says in a file how many moves it shows, and has no button there", async () => {
  await show(
    <PreviewIdentity value="person">
      <MetricCardContent
        metric={metric}
        tree={tree}
        dataset="shop"
        show={6}
        owners={ownership}
      />
    </PreviewIdentity>,
  );
  const moves = document.querySelector("[data-moves-with]");
  expect(moves?.querySelectorAll("li")).toHaveLength(6);
  expect(moves?.textContent).toContain("6 of 7 metrics");
  expect(moves?.querySelector("button")).toBeNull();
});
it("says in a file how many of a term's metrics it shows", async () => {
  const names = ["alpha", "bravo", "charlie", "delta", "echo", "golf", "hotel"];
  await show(
    <PreviewIdentity value="person">
      <GlossaryTerms
        tree={{
          ...tree,
          domains: [
            {
              name: "sales",
              metrics: names.map((name) => ({
                name,
                label: null,
                dataset: "shop",
                tier: "driver",
                tags: [],
                aliases: [],
                summary: null,
              })),
            },
          ],
          terms: [
            {
              id: "term:order",
              kind: "term",
              name: "order",
              label: null,
              aliases: [],
              type: null,
              summary: "What a shopper buys.",
              defined_in: "terms/order.md",
              model: null,
              diagrams: [],
              group: null,
              related_metrics: names.map((name) => `shop.${name}`),
            },
          ],
        }}
      />
    </PreviewIdentity>,
  );
  expect(document.body.textContent).toContain("Echo");
  expect(document.body.textContent).not.toContain("Golf");
  expect(document.body.textContent).toContain("5 of 7 metrics");
});
it("draws the sum's signs and catalog links with a phone column below 768", async () => {
  await show(
    <EquationContent
      metric={{
        ...metric,
        where_it_sits: {
          parent: null,
          siblings: [],
          children: [
            { metric: "orders", sign: 1, dataset: "shop" },
            { metric: "costs", sign: -1, dataset: "shop" },
            { metric: "returns", sign: 1, dataset: "shop" },
          ],
        },
      }}
      tree={{ ...tree, domains: [] }}
      dataset="shop"
    />,
  );
  expect(
    [...document.querySelectorAll("[data-equation-sign]")].map(
      (node) => node.textContent,
    ),
  ).toEqual(["−", "+", "="]);
  expect(
    [...document.querySelectorAll("[data-equation] a")].map((node) =>
      node.getAttribute("href"),
    ),
  ).toEqual([
    "/catalog/metrics/shop/orders",
    "/catalog/metrics/shop/costs",
    "/catalog/metrics/shop/returns",
    "/catalog/metrics/shop/sales",
  ]);
  expect(document.querySelector("[data-equation]")?.className).toContain(
    "flex-col",
  );
  expect(document.querySelector("[data-equation]")?.className).toContain(
    "md:flex-row",
  );
});
it("explains a sum that cannot be shown without exposing hidden operands", async () => {
  await show(
    <EquationContent
      metric={{
        ...metric,
        where_it_sits: {
          parent: null,
          siblings: [],
          children: [],
          incomplete: true,
        },
      }}
      tree={tree}
      dataset="shop"
    />,
  );
  expect(document.body.textContent).toContain("Not visible to you");
  expect(document.body.textContent).not.toContain("has no sum");
  // The parent stands alone; no term is drawn beside the hidden one.
  expect(document.querySelectorAll("[data-equation-card]")).toHaveLength(2);
  expect(
    document.querySelector("[data-equation-card][data-result] a")?.textContent,
  ).toBe("SALES");
});
it("says what it is for, and what to check first without the lines about one metric", async () => {
  await show(
    <MetricCardContent
      metric={metric}
      tree={tree}
      dataset="shop"
      show={6}
      owners={ownership}
    />,
  );
  const usage = document.querySelector("[data-card-group='using']");
  expect(
    [...(usage?.querySelectorAll("h5") ?? [])].map((node) => node.textContent),
  ).toEqual([
    "The question it answers",
    "What it helps decide",
    "When it moves",
  ]);
  expect(usage?.textContent).toContain("Check the price.");
  expect(usage?.textContent).not.toContain("sell more");
});

it("capitalises related labels and reasons while preserving metric keys in links", async () => {
  await show(
    <MetricCardContent
      metric={{
        ...metric,
        moves_with: [
          {
            metric: "orders",
            dataset: "shop",
            label: "orders",
            importance: "high",
            direction: "same way",
            reason: "more [[total_net_sales]] follows demand.",
          },
        ],
      }}
      tree={{
        ...tree,
        domains: [
          {
            name: "sales",
            metrics: [
              {
                name: "total_net_sales",
                label: "Total net sales",
                dataset: "shop",
                tier: null,
              },
            ],
          },
        ],
      }}
      dataset="shop"
      show={6}
      owners={ownership}
    />,
  );
  const related = document.querySelector("[data-moves-with]");
  expect(related?.querySelector("li > a")?.textContent).toBe("Orders");
  expect(related?.querySelector("li > a")?.className).toBe("link");
  expect(related?.textContent).toContain("Same way");
  expect(related?.textContent).toContain(
    "More Total net sales follows demand.",
  );
  expect(
    related?.querySelector('a[href="/catalog/metrics/shop/total_net_sales"]'),
  ).not.toBeNull();
});

it("keeps the server's owner, title and follower line last among fields", async () => {
  await show(
    <MetricCardContent
      metric={metric}
      tree={tree}
      dataset="shop"
      show={6}
      owners={{
        owner_team: "finance",
        owner: {
          email: "owner@example.com",
          name: "Alex",
          title: "Finance lead",
        },
        follower_count: 4,
        following: false,
        can_assign: false,
      }}
    />,
  );
  const meta = document.querySelector("article")?.lastElementChild;
  expect(meta?.hasAttribute("data-card-meta")).toBe(true);
  expect(meta?.textContent).toBe(
    "Owner: Finance · Alex, Finance lead · 4 followers · Who may see it: Everyone signed in",
  );
});

it.each(["visitor", "preview"])(
  "shows the library team's metric card for a signed-in %s without querying ownership",
  async (mode) => {
    const dataset = "template:shop@1.2/dataset:shop";
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    const links = { anchors: [], truncated: false };
    client.setQueryData(metricQuery(dataset, "sales").queryKey, {
      ...metric,
      id: metricId(dataset, "sales"),
      dataset,
      from_template: true,
      defined_in: "semantic/sales.aml",
      definition: "Sales after refunds.",
      aql: null,
      summary: null,
      format: null,
      built_from: links,
      used_by: links,
      mentions: links,
      mentioned_by: links,
      related_terms: [],
      reports: [],
      lineage_summary: { marts: [], root_columns: [], truncated: false },
      freshness: null,
      catalog: tree.catalog,
    });
    client.setQueryData(treeQuery.queryKey, tree);
    if (mode === "visitor") {
      client.setQueryData(meQuery.queryKey, {
        kind: "person",
        id: "reader",
        email: "reader@example.com",
        name: "Reader",
        theme: "system",
        may_admin: false,
        access_version: "v1",
      });
    }
    const get = vi.spyOn(api, "GET");
    try {
      await show(
        <QueryClientProvider client={client}>
          <PreviewIdentity value={mode === "preview" ? "person" : undefined}>
            <MetricCard
              inputs={{
                block: "metric_card",
                metric: { dataset, metric: "sales" },
              }}
              filters={pageFilters(
                [],
                {},
                { today: "2026-11-25", weekStarts: "monday" },
              )}
              width="half"
              theme="light"
              parameter={null}
            />
          </PreviewIdentity>
        </QueryClientProvider>,
      );
      expect(get).not.toHaveBeenCalled();
      expect(document.querySelector("article h3")?.textContent).toBe("Sales");
      expect(
        document.querySelector('article [title="commercial"]')?.textContent,
      ).toBe("Commercial");
    } finally {
      get.mockRestore();
      client.clear();
    }
  },
);
