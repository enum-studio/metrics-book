import type * as apiClient from "../api/client";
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
import { ApiError } from "../api/client";
import type { paths } from "../api/schema";
import { type Shell, shellQuery } from "../pages/data";
import { SHELL } from "../pages/test-open";
import { routeTree } from "../router";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { treeQuery } from "../api/catalog";
import { meQuery } from "../shell/theme";
import { queryRetry } from "../api/query-retry";

vi.mock("../api/client", async (importOriginal) => {
  const original = await importOriginal<typeof apiClient>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});

type Answer =
  paths["/api/v1/search"]["get"]["responses"][200]["content"]["application/json"];
const hits: Answer["anchors"] = [
  ...Array.from({ length: 7 }, (_, index) => ({
    kind: "metric" as const,
    id: `${index === 6 ? "template:shop@1/" : ""}metric:shop.sales_${String(index)}`,
    name: `Sales ${String(index)}`,
    score: index === 1 ? 0.5 : 0.02,
    summary: "Sales after returns.",
    aliases: ["Revenue"],
    from_template: index >= 5,
  })),
  ...(
    [
      "term",
      "dataset",
      "dimension",
      "dbt_column",
      "dbt_model",
      "report",
    ] as const
  ).map((kind) => ({
    kind,
    id: `${kind}:${kind === "report" ? "executive/flash.html" : "shop"}`,
    name: kind,
    score: 0.01,
    summary: "",
    aliases: [],
    from_template: false,
  })),
];
const answer: Answer = {
  anchors: hits.sort((left, right) => right.score - left.score),
  mode: "words",
  notice: "Search used words only.",
  truncated: true,
};
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("matchMedia", () => ({ matches: false }));
let root: Root | undefined;
let client: QueryClient;
afterEach(() => {
  act(() => root?.unmount());
  client.clear();
  vi.useRealTimers();
  document.body.replaceChildren();
});
async function open(
  data: Answer | ApiError = answer,
  path = "/search?q=sales",
  ui?: Shell["ui"],
) {
  vi.useFakeTimers();
  client = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Infinity, retry: queryRetry, retryOnMount: false },
    },
  });
  client.setQueryData(meQuery.queryKey, {
    kind: "anonymous",
    id: "anonymous",
    email: "",
    name: "Public demo",
    theme: "system",
    may_admin: false,
    access_version: "v1",
  });
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  // The router reads which sections are on before it opens a screen.
  client.setQueryData(
    shellQuery.queryKey,
    ui === undefined ? SHELL : { ...SHELL, ui },
  );
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains: [],
    datasets: [],
    terms: [
      {
        id: "dimension:shop",
        name: "shop",
        label: null,
        kind: "dimension",
        aliases: [],
        type: null,
        summary: null,
        defined_in: "shop",
        model: null,
        diagrams: [],
      },
    ],
    truncated: false,
    catalog: { git_sha: "abc", synced_at: "2026-10-30T10:00:00Z" },
  });
  const type = new URL(path, "http://test").searchParams.get("type");
  const key = ["search", "sales", type ?? undefined];
  if (data instanceof ApiError) {
    client.setQueryData(key, answer);
    client
      .getQueryCache()
      .build(client, { queryKey: key })
      .setState({ status: "error", error: data });
  } else client.setQueryData(key, data);
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  return router;
}
async function tick(ms = 150) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}
const text = () => document.querySelector("main")?.textContent;
function button(label: string) {
  const found = [...document.querySelectorAll("main button")].find(
    (element) => element.textContent === label,
  );
  if (!(found instanceof HTMLButtonElement))
    throw new Error(`Missing button ${label}`);
  return found;
}

const groups = () =>
  [...document.querySelectorAll("main section[aria-label] > h2")]
    .map((heading) => heading.textContent)
    .filter((heading) => heading !== "Top result");

it("debounces URL queries for 150 ms and keeps the selected type in the URL", async () => {
  const router = await open();
  await tick(149);
  expect(text()).toContain("Loading search results");
  expect(text()).not.toContain("Top result");
  await tick(1);
  expect(text()).toContain("Top result");
  const tab = [...document.querySelectorAll<HTMLElement>("main nav a")].find(
    (link) => link.textContent === "Fields",
  );
  if (tab === undefined) throw new Error("Missing type tab");
  client.setQueryData(["search", "sales", "field"], { ...answer, anchors: [] });
  await act(async () => {
    tab.dispatchEvent(
      new MouseEvent("click", { bubbles: true, button: 0, cancelable: true }),
    );
    await router.load();
  });
  expect(router.state.location.search).toMatchObject({
    q: "sales",
    type: "field",
  });
  expect(tab.getAttribute("aria-current")).toBe("page");
  client.setQueryData(["search", "returns", "field"], {
    ...answer,
    anchors: [],
  });
  const input = document.querySelector("main input");
  if (!(input instanceof HTMLInputElement))
    throw new Error("Missing search field");
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    );
    if (descriptor?.set === undefined)
      throw new Error("Missing native input setter");
    descriptor.set.call(input, "returns");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await router.load();
  });
  expect(router.state.location.search).toMatchObject({
    q: "returns",
    type: "field",
  });
  await tick();
  expect(text()).toContain("No results");
  expect(text()).not.toContain("No strong match");
  expect(text()).toContain("search in All");
});

it("hides stale hits and prevents revalidation while the next query is debouncing", async () => {
  const router = await open();
  await tick();
  let fetches = 0;
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "fetch") fetches += 1;
  });
  try {
    await act(async () => {
      await router.navigate({ to: "/search", search: { q: "returns" } });
    });
    act(() => {
      void client.invalidateQueries({ queryKey: ["search", "sales"] });
    });
    expect(fetches).toBe(0);
    expect(text()).toContain("Loading search results");
    expect(text()).not.toContain("Sales 1");
  } finally {
    unsubscribe();
  }
});

it("omits empty groups and identifies the models of fields without nesting the best card", async () => {
  const field = {
    ...hits[0],
    kind: "dbt_column" as const,
    id: "dbt_column:orders.metric_name",
    name: "metric_name",
    score: 1,
    summary: "",
    aliases: [],
    from_template: false,
  };
  await open({
    ...answer,
    anchors: [
      field,
      { ...field, id: "dbt_column:customers.metric_name", score: 0.9 },
    ],
  });
  await tick();
  expect(groups()).toEqual(["Fields1"]);
  expect(text()).toContain("Orders");
  expect(text()).toContain("Customers");
  const card = [...document.querySelectorAll("main h2")].find(
    (heading) => heading.textContent === "Top result",
  )?.parentElement;
  expect(card?.querySelector("a")?.classList.contains("border")).toBe(false);
  expect(card?.querySelector("a span")?.getAttribute("title")).toBe(
    "metric_name",
  );
});

it("shows scored links, six counted foldable groups and all results on request", async () => {
  await open();
  await tick();
  expect(text()).toContain("Top result");
  expect(text()).not.toContain("0.50");
  // How the search works is no reader's business.
  expect(text()).not.toContain("Search used words only.");
  expect(text()).toContain("More results exist");
  expect(groups()).toEqual([
    "Reports1",
    "Metrics6",
    "Terms2",
    "Datasets1",
    "Fields1",
    "Tables1",
  ]);
  const more = document.querySelector("main details");
  expect(more?.hasAttribute("open")).toBe(false);
  expect(more?.querySelector("summary")?.textContent).toBe("More 3");
  expect(
    [...(more?.querySelectorAll("h2") ?? [])].map((each) => each.textContent),
  ).toEqual(["Datasets1", "Fields1", "Tables1"]);
  expect(
    document.querySelectorAll('main a[href="/catalog/metrics/shop/sales_1"]')
      .length,
  ).toBe(1);
  expect(text()).not.toContain("Sales 6");
  act(() => {
    button("Show all 6").click();
  });
  expect(text()).toContain("Sales 6");
  expect(text()).toContain("From template");
  expect(
    document.querySelector(
      'main a[href="/catalog/lineage/template%3Ashop%401%2Fmetric%3Ashop.sales_6"]',
    ),
  ).not.toBeNull();
  expect(
    document.querySelector('main a[href="/catalog/terms/dimension%3Ashop"]'),
  ).not.toBeNull();
  expect(
    document.querySelector('main a[href="/reports/executive/flash.html"]'),
  ).not.toBeNull();
});

const partner = (key: string, name: string, summary = "Partner") => ({
  kind: "entity" as const,
  id: `entity:partners/${key}`,
  name,
  score: 2.9,
  summary,
  aliases: [],
  from_template: false,
});

it("puts what carries the name first, linked to its page, and no other top result", async () => {
  await open({
    ...answer,
    anchors: [
      partner("AE:12", "Harbour Club", "Partner · AE:12"),
      partner("QA:3", "Harbour Club", "Partner · QA:3"),
      ...answer.anchors,
    ],
    unsearched: ["Order"],
  });
  await tick();
  expect(groups()[0]).toBe("By name2");
  expect(text()).not.toContain("Top result");
  expect(text()).toContain("Partner · QA:3");
  // The name sought may still stand in the list it left out.
  expect(text()).toContain("Not searched by name: Order.");
  expect(
    document.querySelector('main a[href="/pages/partners/AE%3A12"]'),
  ).not.toBeNull();
});

it("says what it could not search by name when it found nothing", async () => {
  await open({ ...answer, anchors: [], unsearched: ["Order"] });
  await tick();
  expect(text()).toContain("Not searched by name: Order.");
});

it("says there is no strong match below 0.5", async () => {
  await open({
    ...answer,
    anchors: hits.map((hit) => ({ ...hit, score: 0.499 })),
  });
  await tick();
  expect(text()).toContain("No strong match");
  expect(text()).not.toContain("Top result");
});

it("invites an empty query and explains an empty result", async () => {
  const router = await open({ ...answer, anchors: [] }, "/search");
  expect(text()).toContain("Find something by its name");
  await act(async () => {
    await router.navigate({ to: "/search", search: { q: "sales" } });
  });
  await tick();
  expect(text()).toContain("No results");
  expect(text()).not.toContain("No strong match");
  expect(text()).not.toContain("search in All");
  client.setQueryData(["search", "sales", "metric"], {
    ...answer,
    anchors: [],
  });
  await act(async () => {
    await router.navigate({
      to: "/search",
      search: { q: "sales", type: "metric" },
    });
  });
  expect(text()).toContain("search in All");
});

it("opens an explicitly empty public search and fetches results after a query", async () => {
  const requests: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/v1/me")
      return Promise.resolve(
        Response.json({
          kind: "anonymous",
          id: "anonymous",
          name: "Public demo",
          email: "",
          may_admin: false,
          access_version: "v1",
          theme: "system",
        }),
      );
    if (url.pathname === "/api/v1/search") {
      requests.push(url.searchParams.get("q") ?? "");
      return Promise.resolve(Response.json(answer));
    }
    if (url.pathname === "/api/v1/shell")
      return Promise.resolve(Response.json({ filters: [], groups: [] }));
    // Only an open demo has these, so any other public project answers 404.
    if (url.pathname === "/api/v1/ask-in-search/prepared")
      return Promise.resolve(Response.json(null, { status: 404 }));
    return Promise.resolve(Response.json(null));
  });
  try {
    const router = await open(answer, "/search?q=");
    await tick();
    expect(text()).toContain("Find something by its name");
    expect(requests).toEqual([]);
    await act(async () => {
      await router.navigate({ to: "/search", search: { q: "net sales" } });
    });
    await tick();
    await tick(1);
    expect(requests).toEqual(["net sales"]);
    expect(text()).toContain("Top result");
    expect(text()).toContain("Sales 1");
  } finally {
    fetch.mockRestore();
  }
});

it("keeps term fields under Fields when the Fields type is selected", async () => {
  const router = await open();
  client.setQueryData(["search", "sales", "field"], {
    ...answer,
    anchors: [
      {
        ...hits[0],
        kind: "dimension",
        id: "dimension:shop",
        name: "shop",
        summary: "",
        aliases: [],
        score: 0.4,
        from_template: false,
      },
    ],
  });
  await act(async () => {
    await router.navigate({
      to: "/search",
      search: { q: "sales", type: "field" },
    });
  });
  await tick();
  expect(groups()).toEqual(["Fields1"]);
});

it("links a template's metric to the project's own metric page when the catalog is off", async () => {
  await open(answer, "/search?q=sales", {
    enabled: true,
    sections: { off: ["catalog"] },
    links: { metric: "https://portal.example.com/m/{dataset}/{name}" },
  });
  await tick();
  const external = (name: string) =>
    [...document.querySelectorAll<HTMLAnchorElement>("main a")].find((link) =>
      link.textContent.includes(name),
    );
  // The own-catalog hit and the installed template's hit link alike.
  expect(external("Sales 1")?.getAttribute("href")).toBe(
    "https://portal.example.com/m/shop/sales_1",
  );
  act(() => {
    button("Show all 6").click();
  });
  expect(external("Sales 5")?.getAttribute("href")).toBe(
    "https://portal.example.com/m/shop/sales_5",
  );
  // A library item the project lacks gets no metric link.
  expect(external("Sales 6")).toBeUndefined();
});

it.each([403, 503])("shows the api's refusal or error (%s)", async (status) => {
  await open(new ApiError(status, "unavailable", "Search is unavailable."));
  await tick();
  expect(document.querySelector("main [role=alert]")?.textContent).toContain(
    "Search is unavailable.",
  );
});

it("lists a report found by its purpose under Reports and opens its page", async () => {
  await open({
    ...answer,
    truncated: false,
    anchors: [
      {
        kind: "page",
        id: "page:partners/gaps",
        name: "Partner gaps in EU",
        score: 0.016,
        summary: "Where are we short of partners?",
        aliases: [],
        from_template: false,
      },
      ...hits.filter(({ kind }) => kind === "report"),
    ],
  });
  await tick();
  expect(groups()).toEqual(["Reports2"]);
  const link = [...document.querySelectorAll("main a")].find((each) =>
    each.textContent.includes("Partner gaps in EU"),
  );
  expect(link?.getAttribute("href")).toBe("/pages/partners/gaps");
  expect(link?.textContent).toContain("Where are we short of partners?");
  // A question never matches a title exactly; its report is still an answer.
  expect(text()).not.toContain("No strong match");
});

it("lists a chart or table under On your pages, above reports, and opens its page at it", async () => {
  await open({
    ...answer,
    truncated: false,
    anchors: [
      ...hits.filter(({ kind }) => kind === "report"),
      {
        kind: "block",
        id: "block:sales/week/0.1-0123456789ab",
        name: "Net sales by market",
        score: 0.016,
        summary: "Which market sells the most?",
        strong: true,
        opens: { split: "orders.country", key: "table.orders.channel.by" },
        page: { path: "sales/week", title: "Weekly sales" },
        aliases: [],
        from_template: false,
      },
    ],
  });
  await tick();
  expect(groups()[0]).toBe("On your pages1");
  const link = [...document.querySelectorAll("main a")].find((each) =>
    each.textContent.includes("Net sales by market"),
  );
  expect(link?.textContent).toContain("Weekly sales");
  expect(link?.textContent).toContain("Which market sells the most?");
  expect(link?.getAttribute("href")).toBe(
    "/pages/sales/week?table.orders.channel.by=orders.country#block=0.1-0123456789ab",
  );
  expect(text()).not.toContain("No strong match");
});

it("keeps saying there is no strong match above a chart that shares little", async () => {
  await open({
    ...answer,
    truncated: false,
    anchors: [
      {
        kind: "block",
        id: "block:sales/week/0.1-0123456789ab",
        name: "Net sales by market",
        score: 0.016,
        summary: "Which market sells the most?",
        strong: false,
        page: { path: "sales/week", title: "Weekly sales" },
        aliases: [],
        from_template: false,
      },
    ],
  });
  await tick();
  expect(groups()).toEqual(["On your pages1"]);
  expect(text()).toContain("No strong match");
  expect(text()).toContain("Net sales by market");
});

it.each([
  ["All", "/search?q=sales", ["On your pages1"], false],
  ["their own tab", "/search?q=sales&type=block", ["On your pages2"], true],
])(
  "lists a weak chart beside one that answers only in %s",
  async (_, path, listed, shown) => {
    const block = (at: number, name: string, strong: boolean) => ({
      kind: "block" as const,
      id: `block:sales/week/0.${String(at)}-0123456789ab`,
      name,
      score: 0.016,
      summary: "",
      strong,
      page: { path: "sales/week", title: "Weekly sales" },
      aliases: [],
      from_template: false,
    });
    const anchors = [
      block(0, "Return reasons", true),
      block(1, "Sales by city", false),
    ];
    await open({ ...answer, truncated: false, anchors }, path);
    await tick();
    expect(groups()).toEqual(listed);
    expect(text()).toContain("Return reasons");
    if (shown) expect(text()).toContain("Sales by city");
    else expect(text()).not.toContain("Sales by city");
  },
);
