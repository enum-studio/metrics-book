import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../api/catalog";
import { ownHomeQuery } from "../api/curation";
import { routeTree } from "../router";
import { brandQuery } from "../shell/brand";
import { sampleBrand } from "../shell/sample-look.fixture";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { tableQuery } from "./blocks/table/data";
import { pageQuery, shellQuery, type Page, type Shell } from "./data";
import { entityQuery } from "./entity";
import { pageFilters } from "./filters";
import { pageReadQuery, startSnapshot } from "./page-read";
import { STANDARD_LAYOUT } from "./test-layouts";
import "../styles.css";

/*
 * One venue's report in sample data, drawn by the app's own router from
 * answers already in the cache: eight sections, five of them with nothing to show.
 * `window.answerTable(at)` answers the table of the section at `at`, and
 * `?answered=0,1,2` says which are answered from the start; all are without
 * it. empty-sections-browser.test.ts serves it.
 */
const ASKED = new URLSearchParams(location.search);
const PATH = "venues/harbour-baths";
const TODAY = "2026-11-24";
const VENUE = {
  name: "venue",
  dimension: "visits.venue",
  value: "harbour-baths",
  choices: { dataset: "visits", label: null },
};
type Row = Record<string, string | number | null>;
const metric = (name: string, label: string) => ({
  metric: name,
  dataset: "visits",
  label,
});
const TABLES: {
  title: string;
  rows: string;
  columns: ReturnType<typeof metric>[];
  answer: Row[];
}[] = [
  {
    title: "Visits by month",
    rows: "month",
    columns: [
      metric("members", "Members"),
      metric("guest_visits", "Guest visits"),
      metric("late_bookings", "Late bookings"),
    ],
    answer: [
      {
        month: "October",
        members: 455,
        guest_visits: null,
        late_bookings: 9,
      },
      {
        month: "November",
        members: 431,
        guest_visits: 27,
        late_bookings: null,
      },
    ],
  },
  {
    title: "Lane hire",
    rows: "lane",
    columns: [metric("members", "Members")],
    answer: [],
  },
  {
    title: "Class bookings",
    rows: "class",
    columns: [
      metric("members", "Members"),
      metric("late_bookings", "Late bookings"),
    ],
    answer: [
      { class: "Aqua fitness", members: 96, late_bookings: 4 },
      { class: "Swim technique", members: 61, late_bookings: null },
    ],
  },
  {
    title: "Day passes",
    rows: "pass",
    columns: [metric("members", "Members")],
    answer: [],
  },
  {
    title: "Towel rental",
    rows: "item",
    columns: [metric("members", "Members")],
    answer: [],
  },
  {
    title: "What we pay",
    rows: "agreement",
    columns: [metric("members", "Members"), metric("amount", "Amount")],
    answer: [
      { agreement: "Pool entry", members: 1298, amount: 25960 },
      { agreement: "Classes", members: 157, amount: 4710 },
    ],
  },
  {
    title: "Spa treatments",
    rows: "treatment",
    columns: [metric("members", "Members")],
    answer: [],
  },
  {
    title: "Private events",
    rows: "event",
    columns: [metric("members", "Members")],
    answer: [],
  },
];
const TAGS = {
  members: ["unit:count", "rollup:distinct"],
  guest_visits: ["unit:count", "rollup:sum"],
  late_bookings: ["unit:count", "rollup:sum"],
  amount: ["unit:money", "rollup:sum"],
};
const inputsOf = ({ rows, columns }: (typeof TABLES)[number]) => ({
  rows: `visits.${rows}`,
  columns,
});

const SHELL: Shell = {
  days: { today: "2026-11-24", through: "2026-11-23" },
  guides: [],
  guide_jobs: [],
  groups: [
    {
      name: "Venues",
      pages: ["Harbour Baths", "All venues"].map((title) => ({
        path: title === "All venues" ? "venues/overview" : PATH,
        title,
        kind: "dashboard",
        subpages: [],
        badge: null,
        icon: null,
      })),
    },
  ],
  filters: [
    { name: "period", kind: "period", default: "quarter_to_date" },
    { name: "compare", kind: "compare", default: "none" },
    { name: "channel", kind: "dimension", dimension: "visits.channel" },
  ],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
};
const PAGE: Page = {
  days: { today: "2026-11-24", through: "2026-11-23" },
  path: PATH,
  title: "Harbour Baths",
  family: null,
  subtitle: "What members booked here, and what it comes to.",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  filters: ["period", "channel"],
  parameter: VENUE,
  sections: [
    { blocks: [{ statement: { size: "a4" } }] },
    ...TABLES.map((table) => ({
      title: table.title,
      blocks: [{ table: inputsOf(table) }],
    })),
  ],
  exports: ["pdf"],
  csv: true,
};

const client = new QueryClient({
  defaultOptions: {
    queries: {
      enabled: false,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    },
  },
});
const viewer = "person:viewer";
const read = pageReadQuery(PATH, {}, VENUE.value, viewer).queryKey;
const snapshot = { ...startSnapshot(), phase: "done" as const, queries: 0 };
const filters = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
function answerTable(at: number) {
  const table = TABLES[at];
  if (table === undefined) throw new Error(`No table ${String(at)}`);
  const key = `visits.${table.rows}`;
  const { queryKey } = tableQuery(
    inputsOf(table),
    filters,
    VENUE,
    undefined,
    viewer,
    undefined,
    {
      read: { key: read, generation: snapshot.generation },
      block: `${String(at + 1)}.0`,
      name: "table",
    },
  );
  client.setQueryData(queryKey, {
    rows: table.answer.map(({ [table.rows]: name, ...values }) => ({
      [key]: name,
      ...values,
    })),
    key,
    types: {},
    data: { columns: [], rows: [] },
    formats: {},
    tags: TAGS,
    csv: "/api/v1/query-results/result.csv",
    capped: false,
  });
}
Reflect.set(window, "answerTable", answerTable);

client.setQueryData(shellQuery.queryKey, SHELL);
client.setQueryData(pageQuery(PATH).queryKey, PAGE);
client.setQueryData(read, snapshot);
client.setQueryData(brandQuery.queryKey, sampleBrand());
client.setQueryData(meQuery.queryKey, {
  kind: "person",
  id: "viewer",
  name: "Viewer",
  email: "viewer@example.com",
  may_admin: false,
  access_version: "v1",
  theme: ASKED.get("theme") === "dark" ? "dark" : "light",
});
client.setQueryData(viewingQuery.queryKey, null);
client.setQueryData(entityQuery(VENUE, VENUE.value).queryKey, {
  entities: [{ key: VENUE.value, name: "Harbour Baths" }],
  cut: false,
  masked: false,
  by: [],
});
client.setQueryData(ownHomeQuery.queryKey, {
  fallback: true,
  sections: [],
  next_cursor: null,
});
client.setQueryData(treeQuery.queryKey, {
  bridge: null,
  domains: [],
  datasets: [{ id: "dataset:visits", name: "visits", label: null }],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
});
const answered = ASKED.get("answered");
for (const at of answered === null
  ? TABLES.keys()
  : answered.split(",").filter(Boolean).map(Number))
  answerTable(at);

const router = createRouter({
  routeTree,
  context: { queryClient: client },
  history: createMemoryHistory({ initialEntries: [`/pages/${PATH}`] }),
});
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
