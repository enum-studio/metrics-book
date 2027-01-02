import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../../api/catalog";
import { ownHomeQuery } from "../../api/curation";
import { routeTree } from "../../router";
import { brandQuery } from "../../shell/brand";
import { sampleBrand } from "../../shell/sample-look.fixture";
import { meQuery } from "../../shell/theme";
import { viewingQuery } from "../../shell/viewing";
import { pageQuery, shellQuery, type Page, type Shell } from "../data";
import { lastCompleteDay, pageFilters } from "../filters";
import kit from "./custom/look.fixture.json";
import comparison from "./table/comparison.js?raw";
import { tableQuery } from "./table/data";
import "../../styles.css";
import { STANDARD_LAYOUT } from "../test-layouts";

/*
 * A table drawn by a script, on a sample shop's numbers, drawn by the app's
 * own router from answers already in the cache. Only
 * drawn-table-browser.test.ts serves it. The script is the worked example the
 * guide shows: bars for a column that adds up, words for one that does not.
 * The address's hash picks another script, below.
 */
// Fixed, so the month is one still running: on its first day it is the month before.
const TODAY = "2026-11-24";
const DAYS = { today: TODAY, through: lastCompleteDay({ today: TODAY }) };
const VIEWER = "person:viewer";
const SHELL: Shell = {
  days: DAYS,
  guides: [],
  guide_jobs: [],
  groups: [
    {
      name: "Management",
      pages: [
        {
          path: "sales/overview",
          title: "Sales overview",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
  ],
  filters: [
    { name: "period", kind: "period", default: "month_to_date" },
    { name: "compare", kind: "compare", default: "prior_period" },
  ],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
};
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);

const SCRIPT = `
window.started = (window.started ?? 0) + 1;
const root = document.createElement("div");
root.style.cssText = "display:grid;gap:var(--mb-space-3);padding:var(--mb-space-3);color:var(--mb-ink)";
document.body.append(root);
const small = "font-size:var(--mb-type-meta);line-height:var(--mb-leading-meta);color:var(--mb-ink-secondary)";
function draw(block) {
  const { data, chosen, choices, pending } = block;
  const metrics = data.columns.filter((column) => column.kind === "metric");
  // Figures that add up are drawn against one scale; rates are written, never added.
  const lead = metrics.find((column) => column.adds_up) ?? metrics[0];
  const rest = metrics.filter((column) => column !== lead);
  const biggest = Math.max(1, ...data.rows.map((row) => Math.abs(Number(row[lead.name]) || 0)));
  root.style.opacity = pending ? "0.5" : "1";
  root.replaceChildren(...data.rows.map((row) => {
    const line = document.createElement("div");
    line.dataset.row = String(row[data.key]);
    line.style.cssText = "display:grid;grid-template-columns:minmax(6rem,9rem) 1fr;gap:var(--mb-space-3);align-items:center";
    const name = document.createElement("div");
    name.textContent = String(row[data.columns[0].name]);
    name.style.cssText = "font-weight:600;overflow-wrap:anywhere";
    const marks = document.createElement("div");
    const track = document.createElement("div");
    track.style.cssText = "display:flex;align-items:center;gap:var(--mb-space-2)";
    const bar = document.createElement("div");
    bar.style.cssText = "height:var(--mb-space-3);border-radius:var(--mb-radius-chip);background:var(--mb-accent);width:" + (Math.abs(Number(row[lead.name]) || 0) / biggest) * 70 + "%";
    const value = document.createElement("span");
    value.textContent = mb.format(row[lead.name], lead.name);
    value.title = (mb.meaning(lead.name) ?? {}).text ?? lead.full_name;
    track.append(bar, value);
    const words = document.createElement("div");
    words.style.cssText = small + ";display:flex;flex-wrap:wrap;gap:var(--mb-space-1) var(--mb-space-3)";
    for (const column of rest) {
      const part = document.createElement("span");
      part.textContent = column.heading + " " + mb.format(row[column.name], column.name);
      part.title = (mb.meaning(column.name) ?? {}).text ?? column.full_name;
      words.append(part);
    }
    marks.append(track, words);
    line.append(name, marks);
    return line;
  }));
  document.body.dataset.sorted = chosen.sort + " " + chosen.direction;
  mb.fit();
}
draw(Anfra.block);
mb.onData(draw);
`;
/*
 * One written before a drawing could listen: it sorts its rows, draws the first
 * four and writes its own total. It asks for a choice all the same.
 */
const DEAF = `
const rows = [...Anfra.block.data.rows].sort((one, other) => other.sales - one.sales);
document.body.dataset.given = Anfra.block.data.rows.map((row) => row["shop.name"]).join();
const root = document.createElement("div");
root.style.cssText = "display:grid;gap:var(--mb-space-2);padding:var(--mb-space-3);color:var(--mb-ink)";
const euro = (value) => "€" + value.toLocaleString("en-US");
const line = (name, value, share) => {
  const row = document.createElement("div");
  row.dataset.row = name;
  row.style.cssText = "display:grid;grid-template-columns:minmax(6rem,9rem) 1fr 5rem;gap:var(--mb-space-3);align-items:center";
  const label = document.createElement("div");
  label.textContent = name;
  label.style.fontWeight = "600";
  const bar = document.createElement("div");
  bar.style.cssText = "height:var(--mb-space-3);border-radius:var(--mb-radius-chip);background:var(--mb-accent);width:" + share * 100 + "%";
  const amount = document.createElement("div");
  amount.textContent = euro(value);
  amount.style.textAlign = "right";
  row.append(label, bar, amount);
  return row;
};
root.append(...rows.slice(0, 4).map((row) => line(row["shop.name"], row.sales, row.sales / rows[0].sales)));
root.append(line("All shops", rows.reduce((sum, row) => sum + row.sales, 0), 0));
document.body.append(root);
if (typeof mb.choose === "function")
  mb.choose("sort", "orders").catch((error) => { document.body.dataset.refused = error.message; });
`;
/** Scripts that listen after their first draw: by name, or through another one. */
const LATE = SCRIPT.replace(
  "mb.onData(draw);",
  "setTimeout(() => mb.onData(draw), 1500);",
);
/** Later than the three seconds its table waits; it logs each start. */
const LATER = `console.log("drawing starts");
${SCRIPT.replace(
  "mb.onData(draw);",
  "setTimeout(() => mb.onData(draw), 8000);",
)}`;
const HIDDEN = SCRIPT.replace(
  "mb.onData(draw);",
  "const host = mb; setTimeout(() => host.onData(draw), 1500);",
);
/** Says it listens without doing so, and asks for a choice nobody pressed for. */
const CLAIMS = `${DEAF}
parent.postMessage({ type: "anfra:event", name: "block.listening", payload: true }, "*");
setTimeout(() => mb.choose("sort", "orders").catch((error) => { document.body.dataset.claimed = error.message; }), 1000);
`;
/** Names mb.onData in a comment and never calls it. */
const COMMENT = `// Later: mb.onData(draw).
${DEAF}`;
/** Writes what the table gives by role onto the document, for the test to read. */
const ROLES = `
function draw(block) {
  const { data } = block;
  document.body.dataset.roles = JSON.stringify(data.roles);
  document.body.dataset.changes = JSON.stringify(data.changes);
  document.body.dataset.masked = JSON.stringify(data.masked);
  document.body.dataset.columnroles = data.columns.filter((column) => column.role).map((column) => column.name + ":" + column.role).join();
  document.body.dataset.rows = String(data.rows.length);
}
draw(Anfra.block);
mb.onData(draw);
`;
/**
 * What a table's script is told of the metrics it lists: a listed one the page
 * describes is answered; a listed one it does not describe, and one it
 * describes but the table does not list, are not, and mb.rows opens nothing.
 */
const METRICS = `
(async () => {
  const note = (name, value) => { document.body.dataset[name] = value; };
  note("listed", String(((await mb.metric("shop.sales")) ?? {}).name));
  note("ghost", String(await mb.metric("shop.ghost")));
  note("unlisted", String(await mb.metric("shop.orders")));
  for (const [name, metric] of [["ghostrows", "shop.ghost"], ["unlistedrows", "shop.orders"]])
    note(name, String(await mb.rows(metric, []).catch(() => "refused")));
  note("rows", String(Anfra.block.data.rows.length));
})();
mb.onData(() => {});
`;
/**
 * Marks each row with its key and lets the keyboard stop at it. Before anybody
 * presses, it plays a right click of its own, which is none.
 */
const MENU = `${SCRIPT.replace(
  "line.append(name, marks);",
  "line.dataset.mbKey = String(row[data.key]); line.tabIndex = 0; line.append(name, marks);",
)}
setTimeout(() => document.querySelector("[data-mb-key]").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })), 200);
`;
const SCRIPTS: Readonly<Record<string, string>> = {
  menu: MENU,
  deaf: DEAF,
  late: LATE,
  later: LATER,
  hidden: HIDDEN,
  claims: CLAIMS,
  comment: COMMENT,
  roles: ROLES,
};
/** Half stands beside a taller block, in the same row of the page. */
const [WHICH = "", TOTALS, HALF] = location.hash.slice(1).split("+");

/** The roles variant: columns that say what they are, one with a change. */
const ROLED = WHICH === "roles";
/** The comparison variant: rows are figures, each with its normal range. */
const COMPARED = WHICH === "comparison" || WHICH === "metrics";
/** The metrics variant lists one the page describes, and one it does not. */
const LISTED_ONLY = WHICH === "metrics";
const COMPARED_COLUMNS = [
  { dimension: "shop.figure", role: "metric" },
  { dimension: "shop.own", role: "own" },
  { dimension: "shop.low", role: "low" },
  { dimension: "shop.high", role: "high" },
  { dimension: "shop.group", role: "group" },
  { dimension: "shop.peers", role: "count" },
  { dimension: "shop.few", role: "small" },
  { dimension: "shop.few_why", role: "small_reason" },
];
const COLUMNS = COMPARED
  ? COMPARED_COLUMNS
  : ROLED
    ? [
        { metric: "sales", dataset: "shop", change: "percent", role: "own" },
        { metric: "return_rate", dataset: "shop", change: "percent" },
        { metric: "orders", dataset: "shop", role: "count" },
        { dimension: "shop.city", role: "group" },
      ]
    : [
        { metric: "sales", dataset: "shop" },
        { metric: "orders", dataset: "shop" },
        { metric: "return_rate", dataset: "shop" },
        { metric: "average_order_value", dataset: "shop" },
      ];
const TABLE = {
  rows: "shop.name",
  columns: COLUMNS,
  draw: COMPARED ? "comparison" : "ranked_bars",
  ...(COMPARED && {
    dataset: "shop",
    // As the page catalog words them: one entry for each, naming its dataset.
    metrics: (LISTED_ONLY
      ? ["sales", "ghost"]
      : [
          "sales",
          "orders",
          "return_rate",
          "average_order_value",
          "rating",
          "visits",
        ]
    ).map((metric) => ({ dataset: "shop", metric })),
  }),
  search: true,
  sortable: true,
  ...(TOTALS !== undefined && { totals: true }),
  code: {
    text: LISTED_ONLY
      ? METRICS
      : COMPARED
        ? comparison
        : (SCRIPTS[WHICH] ?? SCRIPT),
  },
  width: HALF === undefined ? "full" : "half",
};
const TALL = {
  text: Array.from({ length: 40 }, () => "A line of a taller block.").join(
    "\n\n",
  ),
  width: "half",
};
const metric = (label: string, format: string, tags: string[]) => ({
  label,
  format,
  tags,
  values: { date: "shop.ordered_at" },
  // One shop's number is the metric filtered to it, and it has rows.
  row: { own: true, listed: true },
});
const DESCRIPTORS = {
  "shop.sales": metric("Net sales", "€#,##0", [
    "unit:money",
    "rollup:sum",
    "direction:higher_is_better",
  ]),
  "shop.orders": metric("Orders", "#,##0", [
    "unit:count",
    "rollup:sum",
    "direction:higher_is_better",
  ]),
  "shop.return_rate": metric("Return rate", "0.0%", [
    "unit:rate",
    "rollup:ratio",
    "direction:lower_is_better",
  ]),
  "shop.average_order_value": metric("Average order value", "€#,##0.00", [
    "unit:money",
    "rollup:average",
    "direction:higher_is_better",
  ]),
  "shop.rating": metric("Rating", "0.0", [
    "unit:quantity",
    "rollup:average",
    "direction:higher_is_better",
  ]),
  "shop.visits": metric("Visits", "#,##0", [
    "unit:count",
    "rollup:sum",
    "direction:neutral",
  ]),
};
const TEXTS: Record<string, string> = {
  "shop.sales": "What shops sold after returns, without VAT.",
  "shop.orders": "The orders placed in the period.",
  "shop.return_rate": "The share of orders sent back.",
  "shop.average_order_value": "What one order is worth on average.",
  "shop.rating": "The average of the ratings shoppers gave.",
  "shop.visits": "The visits to the shop.",
};
const DRAWN = {
  viewer: VIEWER,
  items: Object.fromEntries(
    Object.entries(DESCRIPTORS).map(([key, item]) => [
      key,
      {
        label: item.label,
        short_name: null,
        format: item.format,
        tags: item.tags,
        text: TEXTS[key] ?? "",
      },
    ]),
  ),
};
const PAGE = {
  path: "sales/overview",
  title: "Sales overview",
  family: null,
  subtitle: "How the shops sell.",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  filters: ["period", "compare"],
  parameter: null,
  metric_descriptors: { viewer: VIEWER, items: DESCRIPTORS },
  drawn_metrics: DRAWN,
  descriptions: {
    viewer: VIEWER,
    metrics: {
      "shop.sales": {
        label: "Net sales",
        text: "What shops sold after returns, without VAT.",
      },
      "shop.return_rate": {
        label: "Return rate",
        text: "The share of orders sent back.",
      },
    },
    dimensions: {},
  },
  sections: [
    {
      title: "Shops",
      blocks: [
        { table: TABLE },
        ...(HALF === undefined ? [] : [{ prose: TALL }]),
      ],
    },
  ],
  exports: ["present"],
  csv: true,
} as unknown as Page;

const SHOPS = [
  "Amber Lane",
  "Birch & Co",
  "Cedar Yard",
  "Dune Trading House",
  "Elm Street",
  "Fjord Supply",
].map((name, index) => ({
  "shop.name": name,
  "shop.id": String(index),
  sales: 184200 - index * 23750,
  orders: 2410 - index * 311,
  return_rate: 0.041 + index * 0.006,
  average_order_value: 76.4 + index * 1.7,
  "shop.city": ["Aarhus", "Bergen", "Cork"][index % 3],
  "change:sales": 0.1 - index * 0.04,
  "change:return_rate": 0.05 + index * 0.02,
}));

/** What each figure is, against what is normal for similar shops. */
const FIGURES = [
  ["shop.sales", 212000, 120000, 190000, false, ""],
  ["shop.orders", 2410, 1800, 3000, false, ""],
  ["shop.return_rate", 0.094, 0.03, 0.06, false, ""],
  ["shop.average_order_value", 68.2, 72, 88, false, ""],
  ["shop.rating", 4.6, 4.1, 4.5, true, "Few ratings"],
  ["shop.visits", 340, 200, 900, true, "Few visits"],
].map(([figure, own, low, high, few, why]) => ({
  "shop.figure": figure,
  "shop.own": own,
  "shop.low": low,
  "shop.high": high,
  "shop.group": "Shops of the same size",
  "shop.peers": 24,
  "shop.few": few,
  "shop.few_why": why,
}));

function seed(client: QueryClient) {
  client.setQueryData(shellQuery.queryKey, SHELL);
  client.setQueryData(pageQuery(PAGE.path).queryKey, PAGE);
  // The tokens a drawing draws with; its fonts are links to another site.
  client.setQueryData(
    brandQuery.queryKey,
    sampleBrand({ kit: { ...kit, fonts: [] } }),
  );
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "viewer",
    name: "Viewer",
    email: "viewer@example.com",
    may_admin: false,
    access_version: "v1",
    theme: "system",
  });
  client.setQueryData(viewingQuery.queryKey, null);
  client.setQueryData(ownHomeQuery.queryKey, {
    fallback: true,
    sections: [],
    next_cursor: null,
  });
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains: [],
    datasets: [{ id: "dataset:shop", name: "shop", label: null }],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
  });
  client.setQueryData(
    tableQuery(
      // A page names the block to one a script draws.
      { ...TABLE, block: "table" },
      FILTERS,
      null,
      undefined,
      VIEWER,
      DESCRIPTORS,
    ).queryKey,
    {
      // As a warehouse may answer: in no order a reader asked for.
      rows: COMPARED ? FIGURES : SHOPS.toReversed(),
      key: COMPARED ? "shop.figure" : "shop.id",
      ...(TOTALS !== undefined && {
        totals: {
          sales: 748950,
          orders: 9795,
          return_rate: 0.052,
          average_order_value: 80.65,
        },
      }),
      types: {},
      data: { columns: [], rows: [] },
      ...(ROLED && {
        masked: ["shop.city"],
        tags: {
          sales: ["unit:money", "rollup:sum", "direction:higher_is_better"],
          return_rate: [
            "unit:rate",
            "rollup:ratio",
            "direction:lower_is_better",
          ],
        },
      }),
      formats: {
        sales: "€#,##0",
        orders: "#,##0",
        return_rate: "0.0%",
        average_order_value: "€#,##0.00",
      },
      csv: "/api/v1/query-results/result.csv",
      capped: false,
      ...(WHICH === "menu" && {
        behind: {
          dataset: "shop",
          dates: { shop: "shop.ordered_at" },
          groups: ["shop.id", "shop.name"],
          blank: [],
        },
      }),
    },
  );
}

const client = new QueryClient({
  defaultOptions: {
    queries: { enabled: false, staleTime: Number.POSITIVE_INFINITY },
  },
});
seed(client);
// A drawing's own fonts are read once; the sample shop names none.
client.setQueryDefaults(["own-fonts"], { enabled: true });
const router = createRouter({
  routeTree,
  context: { queryClient: client },
  history: createMemoryHistory({
    initialEntries: [`/pages/sales/overview${location.search}`],
  }),
});
// Changes a page filter, as its bar does.
Reflect.set(window, "otherPeriod", () =>
  router.navigate({
    to: "/pages/$",
    params: { _splat: PAGE.path },
    search: { period: "last_30_days" },
  }),
);
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
