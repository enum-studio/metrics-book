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
import { ApiError } from "../../api/client";
import { routeTree } from "../../router";
import { brandQuery, parseBrand } from "../../shell/brand";
import { DEFAULT_LOOK } from "../../shell/brand-look.fixture";
import { treeQuery, type Tree } from "../../api/catalog";
import { datasetQuery, traceQuery, type Dataset } from "./queries";
import { layout, rowsFor } from "./layout";
import { resourceQualityQuery } from "../quality/queries";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("matchMedia", () => ({ matches: false }));
const anchor = (name: string) => ({
  id: `model:${name}`,
  name,
  label: `Label ${name}`,
  kind: "model" as const,
  summary: "",
  aliases: [],
  from_template: false,
});
const field = (name: string, primary_key = false) => ({
  name,
  primary_key,
  type: "number",
  hidden: false,
  label: name,
});
const join = (from: string, to: string, active = true) => ({
  from: { model: from, field: "customer_id" },
  to: { model: to, field: "id" },
  active,
  cardinality: "many_to_one" as const,
  direction: "one_way" as const,
});
const DATASET: Dataset = {
  ...anchor("shop"),
  id: "dataset:shop",
  label: "Shop",
  description: "Orders and customers",
  tags: [],
  dimensions: [],
  marts: [],
  truncated: false,
  catalog: { git_sha: "abc", synced_at: "2026-10-30T10:00:00Z" },
  models: [
    { ...anchor("customers"), fields: [field("id", true)] },
    {
      ...anchor("orders"),
      fields: [
        field("amount"),
        field("order_id", true),
        field("customer_id"),
        field("channel"),
      ],
    },
    { ...anchor("regions"), fields: [field("id", true)] },
  ],
  relationships: [
    join("orders", "customers"),
    {
      ...join("orders", "regions", false),
      to: { model: "regions", field: "id" },
    },
  ],
  metrics: [
    {
      ...anchor("total_sales"),
      id: "metric:shop.total_sales",
      kind: "metric",
      summary: "Sales after refunds",
      aliases: ["Revenue", "Turnover"],
    },
  ],
};
const TREE: Tree = {
  bridge: null,
  domains: [
    {
      name: null,
      metrics: [
        {
          name: "total_sales",
          label: "Total sales (tree label)",
          dataset: "shop",
          tier: null,
        },
      ],
    },
  ],
  datasets: [],
  terms: [
    {
      id: "dimension:orders.channel",
      name: "channel",
      label: "Channel",
      kind: "dimension",
      aliases: [],
      type: "string",
      summary: null,
      defined_in: "orders.channel",
      model: null,
      diagrams: [],
    },
  ],
  truncated: false,
  catalog: DATASET.catalog,
};
const scroll = vi.fn();
HTMLElement.prototype.scrollIntoView = scroll;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});
async function open(
  dataset = DATASET,
  state: "ready" | "loading" | "error" | "refused" = "ready",
  search = "",
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
    },
  });
  queryClient.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  queryClient.setQueryData(treeQuery.queryKey, TREE);
  if (state === "ready")
    queryClient.setQueryData(datasetQuery("shop").queryKey, dataset);
  if (state === "error" || state === "refused")
    queryClient
      .getQueryCache()
      .build(queryClient, { queryKey: [...datasetQuery("shop").queryKey] })
      .setState({
        status: "error",
        error: new ApiError(
          state === "refused" ? 404 : 503,
          "unavailable",
          "Dataset unavailable",
        ),
      });
  for (const model of dataset.models) {
    for (const field of model.fields) {
      const node = `dimension:${model.name}.${field.name}`;
      const level = "column";
      queryClient.setQueryData(traceQuery(node).queryKey, {
        node,
        direction: "up",
        level,
        depth: 1,
        hidden_count: 0,
        truncated: false,
        catalog: dataset.catalog,
        edges: [],
        nodes: [
          {
            kind: "node",
            node_kind: "dbt_column",
            id: "dbt_column:mart.value",
            name: "value",
            label: null,
            depth: 1,
            table: { id: "dbt_model:mart", name: "mart" },
            layer: "mart",
            from_template: false,
          },
        ],
      });
    }
  }
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({
      initialEntries: [`/catalog/datasets/shop${search}`],
    }),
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
  return { router, queryClient };
}
const button = (text: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (node) => node.textContent === text,
  );
  if (!found) throw new Error(`Missing button ${text}`);
  return found;
};
/** A table's header on the diagram, or on the phone list with `list`. */
const header = (table: string, list = false) => {
  const found = document.querySelector<HTMLButtonElement>(
    list
      ? `[data-table-card="${table}"] .model-heading`
      : `[data-model="${table}"] .model-heading`,
  );
  if (!found) throw new Error(`Missing header ${table}`);
  return found;
};
const selectedTitle = () =>
  document.querySelector("h2[data-selected]")?.textContent;
function openSources(field: string) {
  const upstream = document
    .querySelector(`[aria-label="Column lineage for ${field}"]`)
    ?.parentElement?.querySelector("details");
  if (!upstream) throw new Error("Missing upstream field disclosure");
  act(() => {
    upstream.open = true;
    upstream.dispatchEvent(new Event("toggle"));
  });
  return upstream;
}

it("keeps primary keys and both join ends, without inferring a primary key", () => {
  const orders = DATASET.models[1];
  if (!orders) throw new Error("missing orders");
  expect(
    rowsFor(orders, DATASET.relationships, false).map((field) => field.name),
  ).toEqual(["order_id", "customer_id"]);
});
it("places a shared dimension one column after its rightmost source", () => {
  const dataset = {
    ...DATASET,
    relationships: [
      join("orders", "customers"),
      join("customers", "regions"),
      join("orders", "regions"),
    ],
  };
  const placed = layout(dataset);
  expect(placed.map(({ model, column }) => [model.name, column])).toEqual([
    ["orders", 0],
    ["customers", 1],
    ["regions", 2],
  ]);
  expect(
    layout({
      ...DATASET,
      relationships: [join("orders", "customers"), join("customers", "orders")],
    }),
  ).toHaveLength(3);
});
it("renders cards with only keys and join fields, key badges, lines marked n and 1, and the selected table's origins and metrics", async () => {
  await open(DATASET, "ready", "?table=orders");
  expect(header("orders").getAttribute("aria-pressed")).toBe("true");
  expect(header("orders").textContent).toContain("Label orders");
  expect(header("orders").querySelector("code")?.textContent).toBe("orders");
  expect(
    [...document.querySelectorAll('[data-model="orders"] [data-field]')].map(
      (row) => row.getAttribute("data-field"),
    ),
  ).toEqual(["orders.order_id", "orders.customer_id"]);
  expect(
    document.querySelector('[data-field="orders.order_id"] .key-badge')
      ?.textContent,
  ).toBe("PK");
  expect(
    document.querySelector('[data-field="orders.customer_id"] .key-badge')
      ?.textContent,
  ).toBe("FK");
  expect(
    document.querySelector('[data-field="orders.customer_id"]')?.textContent,
  ).toContain("Number");
  const edges = [...document.querySelectorAll("[data-join]")];
  expect(edges[0]?.getAttribute("data-join")).toBe(
    "orders.customer_id:customers.id",
  );
  expect(edges[0]?.querySelector("path")?.getAttribute("d")).toEqual(
    expect.stringMatching(/^M 264 [\d.]+ L.*L 368 [\d.]+$/),
  );
  expect(edges[1]?.getAttribute("class")).toContain("inactive");
  expect(edges[1]?.querySelector("title")?.textContent).toContain("inactive");
  expect(edges[0]?.querySelector("text")?.textContent).toBe("n");
  expect(edges[0]?.querySelectorAll("text")[1]?.textContent).toBe("1");
  expect(selectedTitle()).toContain("Label orders fields");
  expect(document.body.textContent).toContain("Source");
  expect(document.body.textContent).not.toContain("Mart · Value");
  const column = document.querySelector(
    '[aria-label="Column lineage for amount"]',
  );
  expect(column?.getAttribute("href")).toBe(
    "/catalog/lineage/dimension%3Aorders.amount?up=3&down=0&level=columns",
  );
  const upstream = openSources("amount");
  expect(upstream.textContent).toContain("Mart · Value");
  expect(upstream.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/lineage/dbt_column%3Amart.value?up=3&down=0&level=columns",
  );
  expect(
    document.querySelector('a[href="/catalog/metrics/shop/total_sales"]'),
  ).not.toBeNull();
  expect(
    document.querySelector(
      'a[href="/catalog/lineage/model%3Aorders?view=lineage&up=3&down=0&level=models"]',
    ),
  ).not.toBeNull();
  expect(document.body.textContent).not.toContain("0 more");
  expect(document.body.textContent).toContain("Sales after refunds");
  expect(document.body.textContent).toContain("Also called Revenue, Turnover");
});
it("selects a table from its header into the URL, keeps focus on the header and clears it on a second click", async () => {
  const { router } = await open();
  expect(selectedTitle()).toBeUndefined();
  expect(header("orders").getAttribute("aria-pressed")).toBe("false");
  scroll.mockClear();
  await act(async () => {
    header("customers").focus();
    header("customers").click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ table: "customers" });
  expect(router.state.location.hash).toBe("");
  expect(selectedTitle()).toContain("Label customers fields");
  expect(header("customers").getAttribute("aria-pressed")).toBe("true");
  expect(header("customers", true).getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(header("customers"));
  expect(scroll.mock.instances.at(-1)).toBe(
    document.querySelector(".selected-fields"),
  );
  await act(async () => {
    header("customers").click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({});
  expect(selectedTitle()).toBeUndefined();
  expect(document.activeElement).toBe(header("customers"));
});
it("selects a table from its phone card and from the card's more-fields button, which stays out of the tab order", async () => {
  const { router } = await open();
  await act(async () => {
    header("customers", true).click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ table: "customers" });
  expect(document.activeElement).toBe(header("customers", true));
  const more = button("Show 2 more fields");
  expect(more.tabIndex).toBe(-1);
  await act(async () => {
    more.click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ table: "orders" });
  expect(document.activeElement).toBe(header("orders"));
  expect(
    document.querySelector(
      'table[aria-label="Label orders fields"] a[href="/catalog/terms/dimension%3Aorders.channel"]',
    ),
  ).not.toBeNull();
});
it("names each inactive join in the legend and mutes it in the joins table", async () => {
  await open();
  const legend = document.querySelector(".diagram-legend");
  expect(legend?.textContent).toContain("primary key");
  expect(legend?.textContent).toContain("joins on it");
  expect(legend?.textContent).toContain(
    "inactive join: Label orders to Label regions on customer_id",
  );
  const table = document.querySelector('table[aria-label="Joins"]');
  expect(
    [...(table?.querySelectorAll("thead th") ?? [])].map(
      (cell) => cell.textContent,
    ),
  ).toEqual(["From", "To", "Type", "Notes"]);
  const rows = [...(table?.querySelectorAll("tbody tr") ?? [])];
  expect(rows).toHaveLength(2);
  expect(rows[0]?.className).not.toContain("join-inactive");
  expect(rows[0]?.textContent).toContain("Label orders · customer_id");
  expect(rows[0]?.textContent).toContain("Many to one");
  expect(rows[1]?.className).toContain("join-inactive");
  expect(rows[1]?.textContent).toContain("Inactive");
  expect(document.body.textContent).toContain("1 active, 1 inactive");
});
it("lists each table below 768 px with its key, field count and joins in words", async () => {
  await open({
    ...DATASET,
    models: DATASET.models.map((model) =>
      model.name === "orders"
        ? {
            ...model,
            fields: model.fields.map((each) =>
              each.name === "customer_id"
                ? { ...each, label: "Customer" }
                : each,
            ),
          }
        : model,
    ),
  });
  const card = document.querySelector('[data-table-card="orders"]');
  expect(card?.textContent).toContain("Key: order_id · 4 fields");
  expect(
    [...(card?.querySelectorAll(".table-card-joins li") ?? [])].map(
      (item) => item.textContent,
    ),
  ).toEqual([
    "Label customers on Customer, many to one",
    "Label regions on Customer, many to one, inactive",
  ]);
  expect(
    document.querySelector('[data-table-card="customers"]')?.textContent,
  ).toContain("Key: id · 1 field");
  expect(
    document.querySelector('[data-table-card="customers"] .table-card-joins'),
  ).toBeNull();
});
it.each(["loading", "error", "refused", "empty"] as const)(
  "shows the %s state",
  async (state) => {
    await open(
      state === "empty"
        ? { ...DATASET, models: [], relationships: [] }
        : DATASET,
      state === "empty" ? "ready" : state,
    );
    expect(document.body.textContent).toContain(
      state === "loading"
        ? "Loading the dataset"
        : state === "empty"
          ? "No tables"
          : "Dataset unavailable",
    );
    expect(document.querySelector("[data-join]")).toBeNull();
  },
);

it("shows hidden join keys with a marker but excludes other hidden fields from cards and counts", async () => {
  await open(
    {
      ...DATASET,
      models: DATASET.models.map((model) =>
        model.name === "orders"
          ? {
              ...model,
              fields: [
                ...model.fields.map((field) =>
                  field.name === "customer_id"
                    ? { ...field, hidden: true }
                    : field,
                ),
                { ...field("secret_amount"), hidden: true },
              ],
            }
          : model,
      ),
    },
    "ready",
    "?table=orders",
  );
  expect(
    document.querySelector('[data-field="orders.customer_id"]')?.textContent,
  ).toContain("Hidden");
  expect(button("Show 2 more fields")).toBeDefined();
  expect(
    document.querySelector('[data-field="orders.secret_amount"]'),
  ).toBeNull();
  const hiddenRow = [...document.querySelectorAll("tbody tr")].find((row) =>
    row.textContent.includes("secret_amount"),
  );
  expect(hiddenRow?.textContent).toContain("Hidden");
});
it("labels the SVG group, hides join annotations and links every card to lineage", async () => {
  await open();
  expect(document.querySelector(".diagram > svg")?.getAttribute("role")).toBe(
    "group",
  );
  expect(
    document.querySelector(".diagram > svg")?.getAttribute("aria-label"),
  ).toBe("Models and joins");
  expect(
    [...document.querySelectorAll("[data-join]")].every(
      (join) => join.getAttribute("aria-hidden") === "true",
    ),
  ).toBe(true);
  for (const model of DATASET.models)
    expect(
      document
        .querySelector(`[data-model="${model.name}"] a`)
        ?.getAttribute("href"),
    ).toBe(
      `/catalog/lineage/${encodeURIComponent(model.id)}?view=lineage&up=3&down=0&level=models`,
    );
});
it("uses singular counts, matches one-to-one sentences and exposes full cut field names", async () => {
  await open({
    ...DATASET,
    models: DATASET.models.map((model) =>
      model.name === "orders"
        ? {
            ...model,
            fields: model.fields
              .filter((field) => field.name !== "channel")
              .map((field) => ({ ...field, label: "A label" })),
          }
        : model,
    ),
    relationships: DATASET.relationships.map((join) => ({
      ...join,
      cardinality: "one_to_one",
    })),
  });
  expect(button("Show 1 more field")).toBeDefined();
  expect(document.body.textContent).toContain("One to one");
  expect(
    document.querySelector('[data-table-card="orders"]')?.textContent,
  ).toContain("one to one");
  expect(
    document
      .querySelector('[data-field="orders.order_id"]')
      ?.getAttribute("title"),
  ).toBe("order_id");
});
it("shows the policy tags of a card's key fields", async () => {
  await open({
    ...DATASET,
    models: DATASET.models.map((model) =>
      model.name === "orders"
        ? {
            ...model,
            fields: model.fields.map((each) =>
              each.name === "customer_id"
                ? {
                    ...each,
                    policy_tags: [
                      {
                        name: "pii",
                        description: null,
                        masked: true as const,
                        mask: "sha256" as const,
                      },
                    ],
                  }
                : each,
            ),
          }
        : model,
    ),
  });
  const chip = document.querySelector(
    '[data-field="orders.customer_id"] [data-policy-tag="pii"]',
  );
  expect(chip?.textContent).toContain("pii");
  expect(chip?.getAttribute("tabindex")).toBe("-1");
});
it("ignores an unknown table, reads an old model link, and scrolls a shared selection into view", async () => {
  await open(DATASET, "ready", "?table=missing");
  expect(
    document.querySelector('.model-heading[aria-pressed="true"]'),
  ).toBeNull();
  expect(selectedTitle()).toBeUndefined();
  act(() => root?.unmount());
  scroll.mockClear();
  await open(DATASET, "ready", "?model=customers");
  expect(header("customers").getAttribute("aria-pressed")).toBe("true");
  expect(scroll.mock.instances.at(-1)).toBe(
    document.querySelector('[data-model="customers"]'),
  );
});
it("does not scroll without a selected table", async () => {
  scroll.mockClear();
  await open();
  expect(scroll).not.toHaveBeenCalled();
});
it("keeps origin failures quiet inside the field table", async () => {
  const { queryClient } = await open(DATASET, "ready", "?table=orders");
  const upstream = openSources("amount");
  await act(async () => {
    queryClient
      .getQueryCache()
      .find({
        queryKey: traceQuery("dimension:orders.amount").queryKey,
      })
      ?.setState({
        status: "error",
        error: new ApiError(503, "unreachable", "Unavailable"),
      });
    // Query observers notify on the next task.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(upstream.textContent).toContain("Could not load upstream fields.");
  expect(document.querySelector("tbody [role=alert]")).toBeNull();
});
it("shows a field's lineage lock, not what the reader gets, as the Columns tab does (finding 10)", async () => {
  const lock = {
    tag: "pii",
    code: "policy_tags.lineage_untagged",
    origin: "shop.customers.email",
    suggestion: "mb tags apply pii shop.orders.channel",
  };
  const pii = {
    name: "pii",
    description: null,
    masked: true,
    mask: "sha256" as const,
  };
  await open(
    {
      ...DATASET,
      models: DATASET.models.map((model) =>
        model.name === "orders"
          ? {
              ...model,
              fields: model.fields.map((each) =>
                each.name === "channel"
                  ? {
                      ...each,
                      policy_tags: [pii],
                      policy_tags_lineage_untagged: [lock],
                    }
                  : each,
              ),
            }
          : model,
      ),
    },
    "ready",
    "?table=orders",
  );
  const chips = document.querySelector(
    'table[aria-label="Label orders fields"] [role="group"][aria-label="Policy tags"]',
  );
  expect(chips?.querySelector("[data-policy-tag-lock]")?.textContent).toContain(
    "Locked: pii",
  );
  expect(chips?.textContent).not.toContain("hashed for you");
});

const TAGGED: Dataset = {
  ...DATASET,
  tags: ["domain:sales", "other"],
  models: DATASET.models.map((model) =>
    model.name === "orders"
      ? {
          ...model,
          fields: model.fields.map((each) =>
            each.name === "customer_id"
              ? {
                  ...each,
                  masked: true,
                  policy_tags: [
                    {
                      name: "pii",
                      description: null,
                      masked: true as const,
                      mask: "sha256" as const,
                    },
                  ],
                }
              : each.name === "channel"
                ? {
                    ...each,
                    masked: false,
                    policy_tags: [
                      {
                        name: "ops",
                        description: null,
                        masked: false as const,
                      },
                    ],
                  }
                : each,
          ),
        }
      : model,
  ),
};
const tabLink = (text: string) => {
  const found = [
    ...document.querySelectorAll<HTMLAnchorElement>(
      'nav[aria-label="Dataset tabs"] a',
    ),
  ].find((node) => node.textContent === text);
  if (!found) throw new Error(`Missing tab ${text}`);
  return found;
};

it("opens on Overview and keeps the tab in the URL", async () => {
  const { router } = await open(TAGGED);
  expect(tabLink("Overview").getAttribute("aria-current")).toBe("page");
  expect(document.querySelector(".diagram")).not.toBeNull();
  await act(async () => {
    tabLink("Fields").click();
    await router.load();
  });
  expect(router.state.location.href).toContain("tab=fields");
  expect(tabLink("Fields").getAttribute("aria-current")).toBe("page");
  expect(document.querySelector(".diagram")).toBeNull();
  await act(async () => {
    tabLink("Overview").click();
    await router.load();
  });
  expect(router.state.location.href).not.toContain("tab=");
  expect(document.querySelector(".diagram")).not.toBeNull();
});

it("opens the Quality tab from the URL and marks only it as current", async () => {
  const { router, queryClient } = await open(TAGGED, "ready", "?tab=quality");
  expect(tabLink("Quality").getAttribute("aria-current")).toBe("page");
  expect(tabLink("Overview").getAttribute("aria-current")).toBeNull();
  expect(document.querySelector(".diagram")).toBeNull();
  // No score for the dataset: the api's 404 reads as an empty state, not an error.
  await act(async () => {
    queryClient.setQueryData(
      resourceQualityQuery("dataset", "shop").queryKey,
      null,
    );
    await vi.dynamicImportSettled();
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
      "No score yet",
    );
  });
  await act(async () => {
    tabLink("Overview").click();
    await router.load();
  });
  expect(router.state.location.href).not.toContain("tab=");
});

it("shows each field's tags and whether it is masked for the viewer on Fields", async () => {
  await open(TAGGED, "ready", "?tab=fields");
  expect(tabLink("Fields").getAttribute("aria-current")).toBe("page");
  const table = document.querySelector('table[aria-label="Dimensions"]');
  const row = (name: string) =>
    [...(table?.querySelectorAll("tr") ?? [])].find((node) =>
      node.textContent.includes(name),
    );
  expect(row("customer_id")?.textContent).toContain("hashed for you");
  expect(row("customer_id")?.textContent).toContain("Masked");
  expect(row("channel")?.textContent).toContain("ops");
  expect(row("channel")?.textContent).toContain("Shown as is");
  expect(row("amount")?.textContent).toContain("Untagged");
  expect(document.body.textContent).toContain("Sales after refunds");
});

it("lists the viewer's access, domain and masked fields on Access, without roles", async () => {
  await open(TAGGED, "ready", "?tab=access");
  const text = document.body.textContent;
  expect(text).toContain("You can read this dataset");
  expect(text).toContain("domain:sales");
  const table = document.querySelector(
    'table[aria-label="Fields masked for you"]',
  );
  expect(table?.textContent).toContain("customer_id");
  expect(table?.textContent).toContain("hashed for you");
  expect(table?.textContent).not.toContain("channel");
  expect(text).not.toMatch(/role/iu);
});

it("shows the tree's metric labels and the truncated notice on Fields", async () => {
  await open({ ...TAGGED, truncated: true }, "ready", "?tab=fields");
  expect(document.querySelector("main")?.textContent).toContain(
    "Not everything in this dataset is listed here",
  );
  expect(
    document.querySelector(".metric-link")?.textContent,
    "the label comes from the tree, as on Overview",
  ).toBe("Total sales (tree label)");
});

it("says what each masked field gives the viewer on Access", async () => {
  await open(TAGGED, "ready", "?tab=access");
  const table = document.querySelector(
    'table[aria-label="Fields masked for you"]',
  );
  expect(table?.textContent).toContain("Masked");
  const head = [...(table?.querySelectorAll("thead th") ?? [])].map(
    (cell) => cell.textContent,
  );
  const cells = table
    ?.querySelectorAll("tbody tr")[0]
    ?.querySelectorAll("th, td");
  expect(head).toEqual(["Field", "Table", "Policy tags", "What you get"]);
  expect(cells?.length).toBe(head.length);
  expect(cells?.[head.indexOf("What you get")]?.textContent).toContain(
    "Masked",
  );
});

it("says so when nothing is masked or tagged on Access", async () => {
  await open(DATASET, "ready", "?tab=access");
  expect(document.body.textContent).toContain("No domain tag");
  expect(document.body.textContent).toContain(
    "No field of this dataset is masked for you",
  );
});

it("treats an unknown tab as Overview", async () => {
  await open(DATASET, "ready", "?tab=nope");
  expect(tabLink("Overview").getAttribute("aria-current")).toBe("page");
});

it("exposes the full model name in a hover title", async () => {
  await open();
  for (const model of DATASET.models)
    expect(
      document
        .querySelector(`[data-model="${model.name}"] .model-heading strong`)
        ?.getAttribute("title"),
    ).toBe(model.name);
});

it("reads its description as the metric card's markdown, links a named metric and draws no raw HTML", async () => {
  await open({
    ...DATASET,
    description:
      "**Who it is for:** the sales team.\n\nRead [[total_sales]] first.\n\n<b>raw</b><script>alert(1)</script>",
  });
  const description = document.querySelector("[data-dataset-description]");
  if (!description) throw new Error("Missing description");
  expect(description.textContent).not.toContain("**");
  expect(description.querySelector("strong")?.textContent).toBe(
    "Who it is for:",
  );
  expect(description.querySelector("a")?.textContent).toBe(
    "Total sales (tree label)",
  );
  expect(description.querySelector("b, script")).toBeNull();
});

it("draws no description when the dataset has none", async () => {
  await open({ ...DATASET, description: null });
  expect(document.querySelector("[data-dataset-description]")).toBeNull();
});
