import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { ApiError } from "../../api/client";
import { treeQuery, type Tree } from "../../api/catalog";
import TermsList from "./list";
import TermPage, { TermContent } from "./term";
import {
  sections,
  title,
  termQuery,
  lookup,
  labelOf,
  catalogHref,
  type Term,
} from "./data";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const stamp = { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" };
const FIELD_DESCRIPTION =
  "Stock without sales. Cohort is unrelated.\n\n**Aliases:** Dead stock, Unsold inventory\n**Values:** true (no sales), false (sold)\n**Not the same as:** Out of stock, which has no units.";
const CONCEPT_DESCRIPTION =
  "A **group**. Use [[stock_value]] and `is_dead_stock`.\n\n- Shared month";
const field: Tree["terms"][number] = {
  id: "dimension:stock.is_dead_stock",
  name: "is_dead_stock",
  kind: "dimension",
  label: "Is dead stock",
  aliases: ["Dead stock", "Unsold inventory"],
  type: "truefalse",
  defined_in: "stock.is_dead_stock",
  summary: "Stock without sales.",
  model: { id: "model:stock", name: "stock", label: null },
  diagrams: [{ id: "dataset:shop", name: "shop", label: "Shop" }],
};
const other = {
  ...field,
  id: "dimension:stock.is_out_of_stock",
  name: "is_out_of_stock",
  label: "Out of stock",
  aliases: [],
  summary: "No units.",
};
const concept = {
  ...field,
  id: "term:cohort",
  name: "cohort",
  label: "Cohort",
  kind: "term" as const,
  aliases: ["Cohort", "Customer cohort"],
  defined_in: "terms/templates/ecommerce/cohort.md",
  type: null,
  model: null,
  diagrams: [],
  summary: "A group.",
};
const catalog: Tree = {
  bridge: null,
  domains: [
    {
      name: "stock",
      metrics: [
        {
          dataset: "shop",
          name: "stock_value",
          label: "Stock value",
          tier: "driver",
        },
      ],
    },
  ],
  terms: [
    other,
    field,
    concept,
    {
      ...concept,
      id: `term:${"x".repeat(227)}`,
      name: "x".repeat(227),
      label: "Long term",
    },
  ],
  datasets: [],
  truncated: false,
  catalog: stamp,
};
it("links file terms and dimensions by their names and labels them", () => {
  expect(lookup(catalog)("cohort")).toEqual({
    to: "/catalog/terms/$name",
    params: { name: "term:cohort" },
  });
  expect(labelOf(catalog)("cohort")).toBe("Cohort");
  expect(lookup(catalog)(field.id)).toEqual({
    to: "/catalog/terms/$name",
    params: { name: field.id },
  });
});

it("resolves a concept before a field or metric sharing its name", () => {
  const overlapping: Tree = {
    ...catalog,
    domains: [
      {
        name: "stock",
        metrics: [
          {
            dataset: "shop",
            name: "cohort",
            label: "Metric cohort",
            tier: "driver",
          },
        ],
      },
    ],
    terms: [{ ...field, name: "cohort" }, concept],
  };
  expect(lookup(overlapping)("cohort")).toEqual({
    to: "/catalog/terms/$name",
    params: { name: concept.id },
  });
  expect(labelOf(overlapping)("cohort")).toBe("Cohort");
});
const detail = (term: Tree["terms"][number] = concept): Term => ({
  id: term.id,
  name: term.name,
  kind: term.kind,
  label: term.label,
  aliases: term.aliases,
  summary: null,
  definition: CONCEPT_DESCRIPTION,
  related_metrics: [],
  from_template: false,
  catalog: stamp,
});
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});
async function show(
  component: () => React.JSX.Element,
  options: {
    tree?: Tree;
    term?: Term;
    treeError?: ApiError;
    termError?: ApiError;
    search?: string;
  } = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  if (options.tree) client.setQueryData(treeQuery.queryKey, options.tree);
  if (options.term)
    client.setQueryData(termQuery("cohort").queryKey, options.term);
  for (const [queryKey, error] of [
    [treeQuery.queryKey, options.treeError],
    [termQuery("cohort").queryKey, options.termError],
  ] as const)
    if (error)
      client
        .getQueryCache()
        .build(client, { queryKey: [...queryKey] })
        .setState({ status: "error", error });
  const rootRoute = createRootRoute();
  const shell = createRoute({ getParentRoute: () => rootRoute, id: "shell" });
  const tree = createRoute({ getParentRoute: () => shell, id: "tree" });
  const page = createRoute({
    getParentRoute: () => tree,
    path: "catalog/terms/$name",
    component,
  });
  const routeTree = rootRoute.addChildren([
    shell.addChildren([tree.addChildren([page])]),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: [`/catalog/terms/cohort${options.search ?? ""}`],
    }),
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
  return { client, router };
}
const links = (within: ParentNode = document) =>
  [...within.querySelectorAll("a")].map((link) => link.getAttribute("href"));

it("names flags and separates the description sections", () => {
  expect(title(field)).toBe("Dead stock");
  expect(title({ ...field, name: "has_discount_code" })).toBe("Discount code");
  expect(title({ ...field, name: "channel", label: "Marketing channel" })).toBe(
    "Marketing channel",
  );
  expect(sections(FIELD_DESCRIPTION)).toEqual({
    Definition: "Stock without sales. Cohort is unrelated.",
    Aliases: "Dead stock, Unsold inventory",
    Values: "true (no sales), false (sold)",
    "Not the same as": "Out of stock, which has no units.",
  });
});
const headings = (level: string) =>
  [...document.querySelectorAll(level)].map((heading) => heading.textContent);
const filed: Tree = {
  ...catalog,
  terms: [
    other,
    { ...field, domain: "stock.levels" },
    { ...concept, domain: "customers.retention" },
    {
      ...concept,
      id: "term:plan",
      name: "plan",
      label: "Plan",
      domain: "stock",
    },
  ],
};
it("lists the terms by folder as the metrics are, the unfiled ones last", async () => {
  await show(TermsList, { tree: filed });
  expect(document.querySelector(".page-note")?.textContent).toBe(
    "4 terms in 4 folders",
  );
  expect(
    [...document.querySelectorAll('nav[aria-label="Area"] a')].map(
      (choice) => choice.textContent,
    ),
  ).toEqual(["All", "Customers1", "Stock2", "Other1"]);
  // A term in a domain itself is under the domain's heading, beside its folders.
  expect(headings("h2")).toEqual(["Customers1", "Stock2"]);
  expect(headings("h3")).toEqual(["Retention1", "Stock1", "Levels1", "Other1"]);
});
it("narrows the terms to the words and the folder in the address", async () => {
  await show(TermsList, { tree: filed, search: "?q=retention" });
  expect(document.querySelector(".page-note")?.textContent).toBe(
    "1 of 4 terms",
  );
  expect(headings("h3")).toEqual(["Retention1"]);
  act(() => root?.unmount());
  await show(TermsList, { tree: filed, search: "?area=stock" });
  expect(headings("h3")).toEqual(["Stock1", "Levels1"]);
  expect(
    document.querySelector('nav[aria-label="Area"] [aria-current]')
      ?.textContent,
  ).toBe("Stock2");
});
it("keeps one plain table when no term names a folder", async () => {
  await show(TermsList, { tree: catalog });
  expect(document.querySelector(".page-note")?.textContent).toBe("4 terms");
  expect(headings("h2, h3")).toEqual([]);
  expect(document.querySelector('nav[aria-label="Area"]')).toBeNull();
});
it("lists long terms from the tree alone, with real paths, and unique other names", async () => {
  const { client } = await show(TermsList, { tree: catalog });
  expect(
    document
      .querySelector('nav[aria-label="Breadcrumb"] a')
      ?.getAttribute("href"),
  ).toBe("/catalog");
  const rows = [...document.querySelectorAll("ul > li.link-card")];
  expect(rows.map((row) => row.querySelector("a")?.textContent)).toEqual([
    "Cohort",
    "Dead stock",
    "Long term",
    "Out of stock",
  ]);
  expect(rows[1]?.textContent).toContain("Unsold inventory");
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey),
  ).toEqual([treeQuery.queryKey]);
});
it("renders field sections and tree facts with only the stated confusion", async () => {
  const term: Term = {
    ...detail(),
    ...field,
    definition: FIELD_DESCRIPTION,
    related_metrics: [
      {
        id: "metric:shop.stock_value",
        name: "stock_value",
        kind: "metric",
        summary: "Value",
        aliases: [],
        from_template: false,
      },
    ],
  };
  await show(() => <TermContent term={term} catalog={catalog} />);
  expect(document.body.textContent).toContain("true (no sales), false (sold)");
  expect(document.body.textContent).toContain("Yes/no");
  expect(links()).toContain("/catalog/datasets/shop");
  expect(links()).toContain("/catalog/lineage/model%3Astock");
  expect(links()).toContain(
    "/catalog/lineage/dimension%3Astock.is_dead_stock?up=3&down=0&level=columns",
  );
  expect(links()).toContain("/catalog/metrics/shop/stock_value");
  const confused = document.querySelector('[aria-label="Often confused with"]');
  expect(confused && links(confused)).toEqual([
    "/catalog/terms/dimension%3Astock.is_out_of_stock",
  ]);
  expect(document.querySelector("[data-term-aliases]")?.textContent).toBe(
    "Also called Unsold inventory",
  );
});
it("renders term markdown and no-field facts without repeating its name", async () => {
  await show(() => (
    <TermContent
      term={{ ...detail(), domain: "customers.retention" }}
      catalog={catalog}
    />
  ));
  expect(
    document.querySelector('a[href="/catalog/terms?area=customers.retention"]')
      ?.textContent,
  ).toBe("Customers / Retention");
  expect(document.querySelector("strong")?.textContent).toBe("group");
  expect(links()).toContain("/catalog/metrics/shop/stock_value");
  expect(links()).toContain("/catalog/terms/dimension%3Astock.is_dead_stock");
  expect(document.body.textContent).toContain(
    "terms/templates/ecommerce/cohort.md",
  );
  expect(document.querySelector("[data-term-aliases]")?.textContent).toBe(
    "Also called Customer cohort",
  );
});
it("shows the list's loading and empty states", async () => {
  await show(TermsList);
  expect(document.querySelector('[role="status"]')?.textContent).toContain(
    "Loading terms",
  );
  act(() => root?.unmount());
  await show(TermsList, { tree: { ...catalog, terms: [] } });
  expect(document.body.textContent).toContain("No terms yet");
});
it.each([503, 403])("shows the tree's %i error on the list", async (status) => {
  await show(TermsList, {
    treeError: new ApiError(status, "refused", "Catalog unavailable"),
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "Catalog unavailable",
  );
});
it("shows the detail loading and empty states", async () => {
  await show(TermPage, { tree: catalog });
  expect(document.querySelector('[role="status"]')?.textContent).toContain(
    "Loading the term",
  );
  act(() => root?.unmount());
  await show(TermPage, {
    tree: catalog,
    term: { ...detail(), definition: null },
  });
  expect(document.body.textContent).toContain("No definition yet");
});
it("shows an error on the term query independently of the tree", async () => {
  await show(TermPage, {
    tree: catalog,
    term: detail(),
    termError: new ApiError(503, "unavailable", "Term unavailable"),
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "Term unavailable",
  );
});
it("shows a not-found heading and a way back for an unavailable term", async () => {
  await show(TermPage, {
    tree: catalog,
    termError: new ApiError(404, "not_found", "No term by that name"),
  });
  expect(document.querySelector("h1")?.textContent).toBe("Term not found");
  expect(links()).toContain("/catalog/terms");
  expect(document.body.textContent).not.toContain("Something went wrong");
});
it("follows a confusion link through the router", async () => {
  const { router } = await show(() => (
    <TermContent
      term={{ ...detail(field), definition: FIELD_DESCRIPTION }}
      catalog={catalog}
    />
  ));
  const link = document.querySelector<HTMLAnchorElement>(
    '[aria-label="Often confused with"] a',
  );
  if (!link) throw new Error("No confusion link");
  await act(async () => {
    link.dispatchEvent(
      new MouseEvent("click", { bubbles: true, button: 0, cancelable: true }),
    );
    await router.load();
  });
  expect(router.state.location.pathname).toBe(
    "/catalog/terms/dimension%3Astock.is_out_of_stock",
  );
});
it("omits raw field names and case variants from aliases on both screens", async () => {
  const aliases = [
    "is_dead_stock",
    "IS_DEAD_STOCK",
    "Dead stock",
    " dead STOCK ",
    "Unsold inventory",
  ];
  const entry = { ...field, aliases };
  await show(TermsList, { tree: { ...catalog, terms: [entry] } });
  expect(document.querySelector("li.link-card p")?.textContent).toBe(
    "Also called Unsold inventory",
  );
  act(() => root?.unmount());
  await show(() => (
    <TermContent
      term={{ ...detail(entry), definition: FIELD_DESCRIPTION }}
      catalog={catalog}
    />
  ));
  expect(document.querySelector("[data-term-aliases]")?.textContent).toBe(
    "Also called Unsold inventory",
  );
});

it("uses the live catalog resolution for preview metric and term links", () => {
  expect(catalogHref(lookup(catalog)("cohort"))).toBe(
    "/catalog/terms/term%3Acohort",
  );
  expect(catalogHref(lookup(catalog)("stock_value"))).toBe(
    "/catalog/metrics/shop/stock_value",
  );
  expect(catalogHref(lookup(catalog)("missing"))).toBeUndefined();
});
