import type * as apiClient from "../api/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import {
  HEADER_BLOCK,
  headerDimensions,
  partNames,
} from "@metrics-book/charts/page-queries";
import { statementValues } from "@metrics-book/charts/profit-and-loss";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { customDataQuery } from "./blocks/custom/data";
import Pivot from "./blocks/pivot";
import { pageBlocks } from "./blocks/registry";
import { statementQuery } from "./blocks/profit-and-loss/data";
import { tableCsv, tableQuery } from "./blocks/table/data";
import type { Page } from "./data";
import { pageFilters } from "./filters";
import { EntityHead } from "./page-head";
import { PreviewIdentity } from "./preview-context";
import {
  applyLine,
  BlockIdContext,
  PageReadContext,
  pageReadQuery,
  parseLine,
  partSource,
  startSnapshot,
  type BlockRead,
} from "./page-read";

// A metric withheld from the reader: the page read asks for none of it and
// refuses its parts alone, so each block shows its other numbers.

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
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const VIEWER = "preview:person";
const READ = pageReadQuery("sales/overview", {}, null, VIEWER);
const FILTERS = pageFilters(
  [],
  { compare: "none" },
  { today: "2026-11-24", weekStarts: "monday" },
);
const ERROR = {
  status: 403,
  code: "masked_field_use",
  message: "The field is masked for you.",
  field: "cost",
  value: "supplier_terms",
};
const ref = (metric: string) => ({ metric, dataset: "shop" });
const answer = (fields: string[], records: unknown[][]) => ({
  result_id: "stored",
  next_cursor: null,
  has_more: false,
  total_rows: records.length,
  columns: fields.map((name) => ({ name, semantic_type: "number" })),
  result: { fields, records },
});

/** Every query the browser sent on its own. */
let sent: { dataset: string; aql: string }[] = [];
beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.includes("/metrics/"))
      return Response.json({
        label: null,
        format: "#,##0",
        tags: [],
        values: {
          date: path.endsWith(".cost") ? "dates.cost_date" : "dates.date",
        },
      });
    if (!path.endsWith("/query")) throw new Error(`Unexpected ${path}`);
    sent.push((await request.json()) as (typeof sent)[number]);
    return Response.json(answer(["sales"], [["40"]]));
  });
});
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

/** A read that has landed these lines for block 0.0, and finished. */
function landed(lines: object[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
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
  const snapshot = [
    ...lines.map((line) => ({ block: "0.0", ...line })),
    { done: true, queries: 1 },
  ].reduce(
    (before, line) => applyLine(before, parseLine(JSON.stringify(line))),
    startSnapshot(),
  );
  client.setQueryData(READ.queryKey, snapshot);
  const read: BlockRead = {
    read: { key: READ.queryKey, generation: snapshot.generation },
    block: "0.0",
  };
  return { client, read };
}
async function draw(
  client: QueryClient,
  block: ReactNode,
  drawn = "table, [role=alert]",
) {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => block }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <PreviewIdentity.Provider value="person">
          <PageReadContext.Provider value={READ}>
            <BlockIdContext.Provider value="0.0">
              <RouterProvider router={router} />
            </BlockIdContext.Provider>
          </PageReadContext.Provider>
        </PreviewIdentity.Provider>
      </QueryClientProvider>,
    );
    await router.load();
  });
  await act(() =>
    vi.waitFor(() => {
      expect(document.querySelector(drawn)).not.toBeNull();
    }),
  );
}

const PIVOT = {
  rows: "shops.country",
  columns: "shops.channel",
  dataset: "shop",
};
const refused = (part: string) => ({ part, error: ERROR, withheld: true });
const cells = answer(["country", "channel", "sales"], [["DK", "web", "7"]]);

it("opens a pivot on the metric the read answered, without the withheld one in its picker", async () => {
  const { client } = landed([
    refused("pivot:0:cells"),
    { part: "pivot:1:cells", answer: cells },
  ]);
  await draw(
    client,
    <Pivot
      inputs={{ ...PIVOT, metrics: ["cost", "sales", "orders"].map(ref) }}
      filters={FILTERS}
      parameter={null}
      width="full"
      theme="light"
    />,
  );
  expect(document.querySelector("tbody td")?.textContent).toBe("7");
  expect(
    [...document.querySelectorAll("[role=tab]")].map((tab) => [
      tab.textContent,
      tab.getAttribute("aria-selected"),
    ]),
  ).toEqual([
    ["Sales", "true"],
    ["Orders", "false"],
  ]);
  expect(sent).toEqual([]);
});

it("draws a header without the metric the reader may not see, and no query fails for it", async () => {
  const header = {
    dataset: "shop",
    facts: [{ dimension: "shops.country", label: "Country" }, ref("cost")],
  };
  const { client } = landed([
    {
      block: HEADER_BLOCK,
      part: partNames.entity,
      answer: answer(
        headerDimensions(header).map((_, index) => `value_${String(index)}`),
        [["DK"]],
      ),
    },
    {
      block: HEADER_BLOCK,
      ...refused(partNames.period(partNames.figure(ref("cost")), "current")),
    },
  ]);
  await draw(
    client,
    <EntityHead
      page={
        {
          path: "shops/[shop]",
          title: "Shop",
          family: null,
          parameter: { name: "shop", dimension: "shops.id", value: "7" },
          header,
        } as unknown as Page
      }
      filters={FILTERS}
      entity={null}
      lead={undefined}
      live={false}
      exported
      waiting={false}
      tabbed={false}
      named
    />,
    "[data-page-facts]",
  );
  await act(() =>
    vi.waitFor(() => {
      expect(
        document.querySelector("[data-page-facts]")?.textContent,
      ).toContain("Not visible to you");
    }),
  );
  expect(document.querySelector("[data-page-facts] dd")?.textContent).toBe(
    "DK",
  );
  // An export fails on any failed query (settled.ts).
  expect(
    client
      .getQueryCache()
      .getAll()
      .filter((query) => query.state.status === "error"),
  ).toEqual([]);
  expect(sent).toEqual([]);
});

it("writes a header's dates in words, and what a mask leaves of one as it is", async () => {
  const header = {
    dataset: "shop",
    status: "shops.checked_date",
    facts: ["opened_date", "born_date", "code"].map((name) => ({
      dimension: `shops.${name}`,
      label: name,
    })),
  };
  const names = headerDimensions(header).map((_, i) => `value_${String(i)}`);
  const row = headerDimensions(header).map(
    (dimension) =>
      ({
        "shops.checked_date": "2026-12-31T00:00:00.000Z",
        "shops.opened_date": "2027-04-22",
        "shops.born_date": "1984",
        "shops.code": "2027-04-22",
      })[dimension],
  );
  const { client } = landed([
    {
      block: HEADER_BLOCK,
      part: partNames.entity,
      answer: {
        ...answer(names, [row]),
        columns: names.map((name, i) => ({
          name,
          semantic_type: headerDimensions(header)[i]?.endsWith("_date")
            ? "date"
            : "text",
        })),
      },
    },
  ]);
  await draw(
    client,
    <EntityHead
      page={
        {
          path: "shops/[shop]",
          title: "Shop",
          family: null,
          parameter: { name: "shop", dimension: "shops.id", value: "7" },
          header,
        } as unknown as Page
      }
      filters={FILTERS}
      entity={null}
      lead={undefined}
      live={false}
      exported
      waiting={false}
      tabbed={false}
      named
    />,
    "[data-page-status]",
  );
  expect(document.querySelector("[data-page-status]")?.textContent).toBe(
    "31 Dec 2026",
  );
  expect(
    [...document.querySelectorAll("[data-page-facts] dd")].map(
      ({ textContent }) => textContent,
    ),
  ).toEqual(["22 Apr 2027", "1984", "2027-04-22"]);
});

/** A pivot of cost (withheld), sales (the read's) and orders, with one picked. */
async function picked(name: string) {
  const { client } = landed([
    refused("pivot:0:cells"),
    { part: "pivot:1:cells", answer: cells },
  ]);
  await draw(
    client,
    <Pivot
      inputs={{ ...PIVOT, metrics: ["cost", "sales", "orders"].map(ref) }}
      filters={FILTERS}
      parameter={null}
      width="full"
      theme="light"
    />,
  );
  const tab = [
    ...document.querySelectorAll<HTMLButtonElement>("[role=tab]"),
  ].find(({ textContent }) => textContent === name);
  act(() => {
    tab?.click();
  });
  return client;
}
/** Reads the page again, its answer as `respond` gives it. */
async function readAgain(
  client: QueryClient,
  respond: () => Promise<Response>,
) {
  const other = globalThis.fetch;
  vi.stubGlobal("fetch", (request: Request) =>
    new URL(request.url).pathname.endsWith("/read")
      ? respond()
      : other(request),
  );
  await act(async () => {
    client.query({ ...READ, staleTime: 0 }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it("sends nothing for a picked metric until a new read says whether it answers it", async () => {
  const client = await picked("Sales");
  const { promise, resolve } = Promise.withResolvers<Response>();
  await readAgain(client, () => promise);
  expect(document.querySelector("tbody td")).toBeNull();
  expect(sent).toEqual([]);
  await act(async () => {
    resolve(
      new Response(
        [
          { block: "0.0", ...refused("pivot:0:cells") },
          { block: "0.0", part: "pivot:1:cells", answer: cells },
          { done: true, queries: 1 },
        ]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(""),
        { headers: { "content-type": "application/x-ndjson" } },
      ),
    );
    await promise;
  });
  await act(() =>
    vi.waitFor(() => {
      expect(document.querySelector("tbody td")?.textContent).toBe("7");
    }),
  );
  expect(sent).toEqual([]);
});

it("reads a picked metric on its own when the new read fails before any part", async () => {
  // Sales came from the read before this one, so nothing of its own is kept.
  const client = await picked("Sales");
  expect(sent).toEqual([]);
  await readAgain(client, () =>
    Promise.resolve(
      Response.json({ code: "unavailable", message: "Down." }, { status: 503 }),
    ),
  );
  await act(() =>
    vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    }),
  );
  expect(sent[0]?.aql).toContain("sales");
});

it("keeps a withheld column in its place in a joined table, null in its rows and empty in its CSV", async () => {
  const { client, read } = landed([
    {
      part: "table",
      answer: {
        ...answer(["channel", "sales"], [["web", "40"]]),
        table_layout: {
          dataset: "shop",
          key: "orders.channel",
          fields: [
            { name: "orders.channel", alias: "channel" },
            { name: "sales", alias: "sales" },
          ],
          withheld: [{ dataset: "shop", name: "cost", error: ERROR }],
        },
      },
    },
    {
      part: "table:web",
      answer: answer(["channel", "sessions"], [["web", "9"]]),
    },
  ]);
  const table = await client.query(
    tableQuery(
      {
        rows: "orders.channel",
        dataset: "shop",
        columns: [
          ref("cost"),
          { metric: "sessions", dataset: "web" },
          ref("sales"),
        ],
      },
      FILTERS,
      null,
      undefined,
      VIEWER,
      undefined,
      partSource(read, "table"),
    ),
  );
  expect(table.rows).toEqual([
    { "orders.channel": "web", cost: null, sales: "40", sessions: "9" },
  ]);
  // The order of a reader of every column: the main dataset's, then the rest.
  expect(tableCsv(table)).toBe("channel,cost,sales,sessions\r\nweb,,40,9\r\n");
  expect(sent).toEqual([]);
});

// A drawn table keeps its own block, which refuses a script that does not
// listen and names the column beside one that does:
// blocks/table/table-breakdown_security_test.tsx.
it.each([
  [
    "profit_and_loss",
    { compare: false, lines: [{ metric: ref("cost") }] },
    [refused("profit_and_loss:0:current")],
  ],
])(
  "refuses a script's %s that a withheld number is missing from",
  async (block, inputs, lines) => {
    const { client, read } = landed(lines);
    await expect(
      client.query(
        customDataQuery(
          {
            inputs: { ...inputs, block, draw: "drawing.js" },
            filters: FILTERS,
            parameter: null,
            width: "full",
            theme: "light",
          } as never,
          undefined,
          VIEWER,
          undefined,
          read,
        ),
      ),
    ).rejects.toMatchObject({ status: 403, kind: "masked_field_use" });
  },
);

it("shows the refusal of a pivot whose every metric is withheld", async () => {
  const { client } = landed([
    refused("pivot:0:cells"),
    refused("pivot:1:cells"),
  ]);
  await draw(
    client,
    <Pivot
      inputs={{ ...PIVOT, metrics: ["cost", "margin"].map(ref) }}
      filters={FILTERS}
      parameter={null}
      width="full"
      theme="light"
    />,
  );
  expect(document.querySelector("table")).toBeNull();
  expect(sent).toEqual([]);
});

it.each([true, "rows"] as const)(
  "keeps a table's withheld column empty in its rows, its CSV and its total (totals: %s)",
  async (totals) => {
    const { client, read } = landed([
      {
        part: "table",
        answer: {
          ...answer(["channel", "sales"], [["web", "40"]]),
          table_layout: {
            dataset: "shop",
            key: "orders.channel",
            fields: [
              { name: "orders.channel", alias: "channel" },
              { name: "sales", alias: "sales" },
            ],
            withheld: [{ dataset: "shop", name: "cost", error: ERROR }],
          },
        },
      },
      ...(totals === true
        ? [{ part: "table_total:shop", answer: answer(["sales"], [["40"]]) }]
        : []),
    ]);
    const table = await client.query(
      tableQuery(
        {
          rows: "orders.channel",
          // The first metric is the withheld one, and no dataset is named.
          columns: [ref("cost"), ref("sales")],
          totals,
        },
        FILTERS,
        null,
        undefined,
        VIEWER,
        undefined,
        partSource(read, "table"),
      ),
    );
    expect(table.rows).toEqual([
      { "orders.channel": "web", sales: "40", cost: null },
    ]);
    expect(table.withheld).toEqual([
      { dataset: "shop", name: "cost", error: ERROR },
    ]);
    expect(table.totals).toEqual({ sales: "40" });
    expect(table.csv).toBeNull();
    const label = totals === true ? "Total" : "Total of 1 row";
    expect(tableCsv(table)).toBe(
      `channel,cost,sales\r\nweb,,40\r\n${label},,40\r\n`,
    );
    // The total of the shown rows is the browser's own query: not of the cost.
    expect(sent).toHaveLength(totals === true ? 0 : 1);
    // It keeps the period of the withheld first metric, as the read does.
    for (const { aql } of sent) {
      expect(aql).not.toContain("cost:");
      expect(aql).toContain("dates.cost_date >= @");
    }
  },
);

it("puts each statement value on its own line when a withheld line is left out of the columns", async () => {
  const { client, read } = landed([
    refused("profit_and_loss:1:current"),
    { part: "profit_and_loss:0:current", answer: answer(["value"], [["100"]]) },
    { part: "profit_and_loss:3:current", answer: answer(["value"], [["8"]]) },
    { part: "profit_and_loss:4:current", answer: answer(["value"], [["30"]]) },
    {
      part: "profit_and_loss:columns:0",
      // The read's columns: lines 0, 3 and 4, by place.
      answer: answer(
        ["bucket", "value_0", "value_1", "value_2"],
        [["2026-11-01", "100", "8", "30"]],
      ),
    },
  ]);
  const data = await client.query(
    statementQuery(
      {
        compare: false,
        lines: [
          { metric: ref("sales") },
          { metric: ref("cost"), sign: -1 },
          {
            label: "Other",
            sign: -1,
            lines: [{ metric: ref("rent") }],
          },
          { metric: ref("profit"), total: true },
        ],
      },
      FILTERS,
      null,
      undefined,
      VIEWER,
      read,
    ),
  );
  expect(data.current).toEqual([100, null, null, 8, 30]);
  expect(data.cells.map((row) => row[0])).toEqual([100, null, null, 8, 30]);
  expect(data.withheld).toEqual([1]);
  expect(sent).toEqual([]);
});

it.each([
  ["with", "dates.date"],
  ["without", null],
])(
  "gives a group that would sum a withheld line %s a date no value instead of the rest of it",
  async (_, date) => {
    const respond = globalThis.fetch;
    vi.stubGlobal("fetch", (request: Request) =>
      new URL(request.url).pathname.endsWith(".cost")
        ? Promise.resolve(
            Response.json({
              label: null,
              format: "#,##0",
              tags: [],
              values: { date },
            }),
          )
        : respond(request),
    );
    const { client, read } = landed([
      refused("profit_and_loss:1:current"),
      { part: "profit_and_loss:2:current", answer: answer(["value"], [["8"]]) },
      {
        part: "profit_and_loss:columns:0",
        answer: answer(["bucket", "value_0"], [["2026-11-01", "8"]]),
      },
    ]);
    const data = await client.query(
      statementQuery(
        {
          compare: false,
          lines: [
            {
              label: "Costs",
              lines: [{ metric: ref("cost") }, { metric: ref("rent") }],
            },
          ],
        },
        FILTERS,
        null,
        undefined,
        VIEWER,
        read,
      ),
    );
    expect(data.withheld).toEqual([0, 1]);
    const raw = (index: number) => data.current[index] ?? null;
    expect(statementValues(data.lines, raw, new Set(data.withheld))).toEqual([
      null,
      null,
      8,
    ]);
    // Without the set the group would show the rest as its whole.
    expect(statementValues(data.lines, raw)).toEqual([8, null, 8]);
  },
);

it("keeps a masked waterfall scalar out of the residual and plot", async () => {
  const Waterfall = pageBlocks(() => null).waterfall;
  expect(Waterfall).toBeDefined();
  if (!Waterfall) throw new Error("The waterfall block must be registered.");
  const { client } = landed([
    { part: "waterfall:current:opening", answer: answer(["value"], [["120"]]) },
    { part: "waterfall:current:closing", answer: answer(["value"], [["150"]]) },
    {
      part: "waterfall:current:0:0",
      answer: {
        ...answer(["value"], [[null]]),
        masked_fields: [{ field: "value", mask: "null", tag: "restricted" }],
      },
    },
  ]);
  await draw(
    client,
    <Waterfall
      inputs={{
        count: ref("stock"),
        label: "units in stock",
        compare: false,
        steps: [{ terms: [ref("received")], label: "Received" }],
      }}
      filters={FILTERS}
      parameter={null}
      width="full"
      theme="light"
    />,
  );
  const table = document.querySelector("table");
  expect(table?.textContent).toContain("Not available");
  expect(table?.textContent).not.toContain("Other");
  expect(table?.querySelector("tbody tr:last-child")?.textContent).toContain(
    "150",
  );
  expect(document.querySelector("[data-bar]")).toBeNull();
  expect(sent).toEqual([]);
});
