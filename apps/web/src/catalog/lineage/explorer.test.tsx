import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { useDialogs } from "../../shell/dialog-test";
import type { LineageState } from "../../url-state";
import { FIT_FLOOR, fitViewport } from "./canvas";
import { nodeColumnsQuery } from "./detail";
import { Explorer } from "./explorer";
import type { Graph, LineageNode } from "./graph";
import { lineageQuery } from "./queries";
import { readable } from "../../shell/text";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
useDialogs();

/** How often a card read the board: once per card render. */
const boardReads = vi.hoisted(() => ({ count: 0 }));
// A named type: semgrep cannot parse typeof import() as a type argument.
type Board = typeof import("./board");
vi.mock("./board", async (original) => {
  const actual = await original<Board>();
  return {
    ...actual,
    useBoard: () => {
      boardReads.count += 1;
      return actual.useBoard();
    },
  };
});

const node = (
  id: string,
  node_kind: LineageNode["node_kind"],
  layer: string,
  extra: Partial<LineageNode> = {},
): LineageNode => ({
  kind: "node",
  id,
  name: id.slice(id.indexOf(":") + 1),
  label: null,
  node_kind,
  layer,
  depth: 0,
  from_template: false,
  table: null,
  ...extra,
});
const edge = (parent_id: string, child_id: string) => ({
  parent_id,
  child_id,
  edge_type: "depends_on",
  level: "table" as const,
});
const ROOT = "dbt_model:orders";
const graph: Graph = {
  nodes: [
    node(ROOT, "dbt_model", "mart", { description: "One row per order." }),
    node("dbt_model:stg_orders", "dbt_model", "staging", {
      description: "Orders as **Shopify** sends them.",
      materialization: "view",
    }),
    node("raw_table:shop.orders", "raw_table", "raw"),
    node("dbt_model:stg_customers", "dbt_model", "staging"),
    node("metric:sales.net_sales", "metric", "semantic", {
      dataset: "sales",
      label: "Net sales",
    }),
  ],
  edges: [
    edge("raw_table:shop.orders", "dbt_model:stg_orders"),
    // A parent the reader may not see: the API left its node out.
    edge("dbt_model:secret", "dbt_model:stg_orders"),
    edge("dbt_model:stg_orders", ROOT),
    edge("dbt_model:stg_customers", ROOT),
    edge(ROOT, "metric:sales.net_sales"),
  ],
  truncated: false,
};
const state: LineageState = {
  up: 3,
  down: 1,
  metrics: true,
  level: "models",
  view: "lineage",
};

let root: Root | undefined;
let client: QueryClient;
const announced: string[] = [];

beforeEach(() => {
  announced.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(lineageQuery(ROOT, state).queryKey, graph);
  client.setQueryData(nodeColumnsQuery("dbt_model:stg_orders").queryKey, {
    root: node("dbt_model:stg_orders", "dbt_model", "staging", {
      columns: Array.from({ length: 10 }, (_, index) => ({
        id: `dbt_column:stg_orders.c${String(index)}`,
        kind: "dbt_column" as const,
        name: `c${String(index)}`,
      })),
    }),
    nodes: [],
    edges: [],
  });
  client.setQueryData(["catalog", "model-tests", "stg_orders"], {
    tests: [{}],
    latest_build: {
      counts: { pass: 3, warn: 0, fail: 1, error: 0, skipped: 0 },
    },
    served_build: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  client.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function show() {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <Explorer node={ROOT} state={state} change={() => undefined} />
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
}

function need(selector: string) {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
}
const card = (id: string) => need(`.lineage-card[data-node-id="${id}"]`);
const nameOf = (id: string) => need(`.lineage-card[data-node-id="${id}"] a`);
const wrapper = (id: string) =>
  need(`.react-flow__node[data-id="${id}"]`).className;
const preview = () => document.querySelector<HTMLElement>(".lineage-preview");
function click(target: Element, init: MouseEventInit = {}) {
  let kept = true;
  act(() => {
    kept = target.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...init,
      }),
    );
  });
  return kept;
}
function rightClick(target: Element) {
  act(() => {
    target.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  return [...document.querySelectorAll("[role=menuitem]")].map(
    (item) => item.textContent,
  );
}
function key(target: Element, name: string) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: name,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

it("traces a clicked card's path to the root and docks its preview, from real data", async () => {
  await show();
  const link = nameOf("dbt_model:stg_orders");
  expect(link.getAttribute("href")).toContain("stg_orders");
  expect(click(link)).toBe(false);
  const opened = preview();
  expect(opened?.querySelector("h2")?.textContent).toBe(readable("stg_orders"));
  expect(opened?.querySelector(".lineage-pv-kind")?.textContent).toBe(
    "Staging · dbt · view",
  );
  expect(opened?.querySelector(".lineage-pv-doc")?.textContent).toBe(
    "Orders as Shopify sends them.",
  );
  expect(link.getAttribute("aria-expanded")).toBe("true");
  expect(link.getAttribute("aria-controls")).toBe(opened?.id);
  // The path between the card and the root lights; the rest fades.
  expect(wrapper("dbt_model:stg_orders")).toContain("lineage-lit");
  expect(wrapper(ROOT)).toContain("lineage-lit");
  expect(wrapper("raw_table:shop.orders")).toContain("lineage-dim");
  expect(wrapper("dbt_model:stg_customers")).toContain("lineage-dim");
  expect(wrapper("metric:sales.net_sales")).toContain("lineage-dim");
  const facts = [
    ...(opened?.querySelectorAll(".lineage-pv-facts > div") ?? []),
  ].map((fact) => fact.textContent);
  expect(facts).toEqual(["Columns10", "Tests1 failing"]);
  expect(
    [...(opened?.querySelectorAll(".lineage-pv-cols code") ?? [])].length,
  ).toBe(8);
  expect(
    opened?.querySelector(".lineage-pv-cols .lineage-pv-note")?.textContent,
  ).toBe("and 2 more");
  // Neighbours come from the drawn graph only: the hidden parent stays unseen.
  const lists = [...(opened?.querySelectorAll(".lineage-pv-sec") ?? [])]
    .filter((section) => section.querySelector(".lineage-pv-list"))
    .map((section) => [
      section.querySelector("h3")?.firstChild?.textContent?.trim(),
      [...section.querySelectorAll(".lineage-pv-name")].map(
        (name) => name.textContent,
      ),
    ]);
  expect(lists).toEqual([
    ["Reads from", ["Shop · Orders"]],
    ["Used by", ["Orders"]],
  ]);
  expect(
    opened?.querySelector<HTMLAnchorElement>(".lineage-pv-actions a")
      ?.textContent,
  ).toBe("View full page");
  expect(opened?.querySelector(".lineage-pv-actions button")?.textContent).toBe(
    "Preview rows",
  );
  expect(need(".lineage-tracing").textContent).toBe(
    `Tracing ${readable("stg_orders")}`,
  );
});

it("closes the preview on Escape, the close button or a second click, and focus returns to the card", async () => {
  await show();
  const link = nameOf("dbt_model:stg_orders");
  click(link);
  key(document.body, "Escape");
  expect(preview()).toBeNull();
  expect(document.activeElement).toBe(link);
  expect(wrapper(ROOT)).not.toContain("lineage-lit");
  click(link);
  click(need("button[aria-label='Close the preview']"));
  expect(preview()).toBeNull();
  expect(document.activeElement).toBe(link);
  click(link);
  click(link);
  expect(preview()).toBeNull();
  expect(link.getAttribute("aria-expanded")).toBe("false");
});

it("keeps a click that asks for a new tab on the link", async () => {
  await show();
  const link = nameOf("dbt_model:stg_orders");
  click(link, { metaKey: true });
  expect(preview()).toBeNull();
});

it("moves the preview to a node from its Reads from and Used by rows", async () => {
  await show();
  click(nameOf("dbt_model:stg_orders"));
  const used = [
    ...document.querySelectorAll<HTMLButtonElement>(".lineage-pv-node"),
  ].find(
    (row) =>
      row.textContent.includes("Orders") && !row.textContent.includes("Shop"),
  );
  if (!used) throw new Error("no Used by row");
  click(used);
  expect(preview()?.querySelector("h2")?.textContent).toBe("Orders");
  // The root's own page is not open here, so it offers its full page.
  expect(
    decodeURIComponent(
      preview()?.querySelector(".lineage-pv-actions a")?.getAttribute("href") ??
        "",
    ),
  ).toBe("/catalog/lineage/dbt_model:orders");
});

it("offers a card's actions on a right click, leaving out what does not apply", async () => {
  await show();
  expect(rightClick(card("dbt_model:stg_orders"))).toEqual([
    "Trace path to Orders",
    "Preview rows",
    "Open full page",
    "Copy name",
  ]);
  expect(need("[role=menu]").getAttribute("aria-label")).toBe(
    "Actions for stg_orders",
  );
  key(document.activeElement ?? document.body, "Escape");
  // The root needs no trace to itself; a metric has no rows and opens as a metric.
  expect(rightClick(card(ROOT))).toEqual([
    "Preview rows",
    "Open full page",
    "Copy name",
  ]);
  key(document.activeElement ?? document.body, "Escape");
  expect(rightClick(card("metric:sales.net_sales"))).toEqual([
    "Trace path to Orders",
    "Open metric",
    "Copy name",
  ]);
});

it("stops offering rows once the API has refused them to this reader", async () => {
  client.setQueryData(["catalog", "model-preview", "stg_orders"], undefined);
  const refused = client
    .getQueryCache()
    .build(client, { queryKey: ["catalog", "model-preview", "stg_orders"] });
  refused.setState({
    status: "error",
    error: new ApiError(403, "forbidden", "Not allowed"),
  });
  await show();
  expect(rightClick(card("dbt_model:stg_orders"))).not.toContain(
    "Preview rows",
  );
  key(document.activeElement ?? document.body, "Escape");
  // The docked preview leaves it out too, and keeps the way to the full page.
  click(nameOf("dbt_model:stg_orders"));
  expect(
    [...(preview()?.querySelectorAll(".lineage-pv-actions > *") ?? [])].map(
      (action) => action.textContent,
    ),
  ).toEqual(["View full page"]);
});

it("drops a pick that leaves the graph and puts focus on the root's card", async () => {
  await show();
  // A real click focuses the link it lands on; a synthetic one does not.
  act(() => {
    nameOf("dbt_model:stg_orders").focus();
  });
  click(nameOf("dbt_model:stg_orders"));
  expect(preview()).not.toBeNull();
  expect(document.activeElement?.closest(".lineage-canvas")).not.toBeNull();
  // A redraw without the picked node, as after a refetch or another depth.
  await act(async () => {
    client.setQueryData(lineageQuery(ROOT, state).queryKey, {
      ...graph,
      nodes: graph.nodes.filter((entry) => entry.id !== "dbt_model:stg_orders"),
      edges: graph.edges.filter(
        (entry) =>
          entry.parent_id !== "dbt_model:stg_orders" &&
          entry.child_id !== "dbt_model:stg_orders",
      ),
    });
    await new Promise((done) => setTimeout(done, 50));
  });
  expect(preview()).toBeNull();
  expect(document.querySelector(".lineage-tracing")).toBeNull();
  expect(document.querySelector(".lineage-dim")).toBeNull();
  expect(document.activeElement).toBe(nameOf(ROOT));
});

it("leaves focus alone on a redraw after a press outside the canvas", async () => {
  await show();
  act(() => {
    nameOf("dbt_model:stg_orders").focus();
  });
  // A press on blank page: focus leaves the canvas with nowhere to go.
  act(() => {
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    nameOf("dbt_model:stg_orders").blur();
  });
  expect(document.activeElement).toBe(document.body);
  await act(async () => {
    client.setQueryData(lineageQuery(ROOT, state).queryKey, {
      ...graph,
      nodes: graph.nodes.filter(
        (entry) => entry.id !== "dbt_model:stg_customers",
      ),
      edges: graph.edges.filter(
        (entry) => entry.parent_id !== "dbt_model:stg_customers",
      ),
    });
    await new Promise((done) => setTimeout(done, 50));
  });
  expect(
    document.querySelector('[data-node-id="dbt_model:stg_customers"]'),
  ).toBeNull();
  expect(document.activeElement).toBe(document.body);
});

it("traces from the menu without opening a preview, says so, and Clear drops it", async () => {
  await show();
  rightClick(card("raw_table:shop.orders"));
  click(need("[data-menu-item=trace]"));
  expect(preview()).toBeNull();
  expect(need(".lineage-tracing").textContent).toBe("Tracing Shop · Orders");
  expect(wrapper("dbt_model:stg_orders")).toContain("lineage-lit");
  expect(wrapper("dbt_model:stg_customers")).toContain("lineage-dim");
  click(need("button[aria-label='Clear the trace']"));
  expect(document.querySelector(".lineage-tracing")).toBeNull();
  expect(wrapper("dbt_model:stg_customers")).not.toContain("lineage-dim");
});

it("opens Preview rows in a sheet at once, through the model preview route", async () => {
  client.setQueryData(["catalog", "model-preview", "stg_orders"], {
    columns: ["order_id"],
    rows: [[1], [2]],
    captured_at: "2026-12-01T10:00:00Z",
  });
  await show();
  click(nameOf("dbt_model:stg_orders"));
  click(need(".lineage-pv-actions button"));
  const sheet = need("dialog[data-side-sheet]");
  expect(sheet.getAttribute("aria-label")).toBe("Rows of stg_orders");
  expect(sheet.textContent).toContain("2 rows");
});

it("fits the board at up to 100%, never below the readable floor", () => {
  expect(
    fitViewport(
      { width: 1000, height: 600 },
      { width: 400, height: 200 },
      { x: 200, y: 100 },
    ),
  ).toEqual({ zoom: 1, x: 300, y: 200 });
  const wide = fitViewport(
    { width: 1000, height: 600 },
    { width: 4000, height: 400 },
    { x: 3000, y: 200 },
  );
  expect(wide.zoom).toBe(FIT_FLOOR);
  // Too wide at the floor: parked with the root at the middle of the pane.
  expect(wide.x).toBeCloseTo(500 - 3000 * FIT_FLOOR);
  const edge = fitViewport(
    { width: 1000, height: 600 },
    { width: 4000, height: 400 },
    { x: 100, y: 200 },
  );
  // Never pans past the board's own edge.
  expect(edge.x).toBe(24);
});

it("leaves the cards alone when the canvas changes state they do not read, such as a hovered line or the legend", async () => {
  await show();
  // jsdom draws no lines (React Flow measures nodes first), so the legend
  // stands in for a hover: both change the canvas, and neither its cards.
  const before = boardReads.count;
  expect(before).toBeGreaterThan(0);
  const legend = [
    ...document.querySelectorAll<HTMLButtonElement>(".lineage-bar button"),
  ].find((button) => button.textContent === "How to read the lineage");
  if (!legend) throw new Error("no legend button");
  click(legend);
  expect(document.querySelector(".pop[data-panel]")).not.toBeNull();
  expect(boardReads.count).toBe(before);
});

it("starts the dots still on a board with many lines, and lets a person turn them on", async () => {
  // Each dot is an animation the page's main thread runs every frame; on a
  // big board without a GPU they kept it busy for good.
  const many = Array.from({ length: 70 }, (_, index) =>
    node(`dbt_model:stg_${String(index)}`, "dbt_model", "staging"),
  );
  client.setQueryData(lineageQuery(ROOT, state).queryKey, {
    ...graph,
    nodes: [...graph.nodes, ...many],
    edges: [...graph.edges, ...many.map((each) => edge(each.id, ROOT))],
  });
  await show();
  const pressed = () =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        "[aria-label='Dots on the lines'] button",
      ),
    ].map((button) => button.getAttribute("aria-pressed"));
  expect(pressed()).toEqual(["false", "true"]);
  click(need("[aria-label='Dots on the lines'] button"));
  expect(pressed()).toEqual(["true", "false"]);
});

it("starts the dots moving on a small board", async () => {
  await show();
  expect(
    need("[aria-label='Dots on the lines'] button").getAttribute(
      "aria-pressed",
    ),
  ).toBe("true");
});

it("starts the dots still under reduced motion, and lets a person turn them on", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  }));
  await show();
  const dots = () =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        "[aria-label='Dots on the lines'] button",
      ),
    ].map((button) => [
      button.textContent,
      button.getAttribute("aria-pressed"),
    ]);
  expect(dots()).toEqual([
    ["Flow", "false"],
    ["Still", "true"],
  ]);
  click(need("[aria-label='Dots on the lines'] button"));
  expect(dots()).toEqual([
    ["Flow", "true"],
    ["Still", "false"],
  ]);
});
