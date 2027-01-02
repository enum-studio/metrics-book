import { act, useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { viewsQuery } from "../../views";
import { pageQuery, type Page } from "../../data";
import { close, openAt, OVER, PAGE } from "../../test-open";
import { meQuery } from "../../../shell/theme";
import { record } from "../records/fixtures";
import type { DrawnMenus } from "../drawn-marks";

type Asked = { filters?: Record<string, unknown>; blocks?: string[] };
type Served = {
  asked: Asked[];
  maskBefore: boolean;
  /** Whether sales are large enough to stand short. */
  large: boolean;
  downloads: string[];
  /** What a read of records waits for. */
  records: Promise<unknown> | undefined;
  /** What the next page reads wait for. */
  reads: Promise<unknown> | undefined;
  /** A stored result's id, or null for one the browser writes. */
  result: string | null;
};
const served = vi.hoisted((): Served => ({
  asked: [],
  maskBefore: false,
  large: false,
  downloads: [],
  records: undefined,
  reads: undefined,
  result: "result",
}));
vi.mock("../../../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../../../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/api/v1/me/recents")
          return new Response(null, { status: 204 });
        if (new URL(request.url).pathname.startsWith("/api/v1/records/"))
          return Response.json(await served.records);
        const body = (await request.json()) as Asked;
        served.asked.push(body);
        await served.reads;
        return new Response(answerTo(body), {
          headers: { "content-type": "application/x-ndjson" },
        });
      },
    }),
  };
});

/** What a drawn table hands its script, each time it draws. */
const drawn = vi.hoisted(() => ({
  given: [] as Record<string, unknown>[],
  quiet: false,
}));
type Drawing = Record<string, unknown> & {
  script: string;
  onListening: (listens: boolean) => void;
};
vi.mock("../drawn-marks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../drawn-marks")>()),
  // Says what the frame says of its script, unless the test says it itself.
  DrawnMarks(props: Drawing) {
    drawn.given.push(props);
    const { script, onListening } = props;
    useEffect(() => {
      if (!drawn.quiet) onListening(script.includes("mb.onData"));
    }, [script, onListening]);
    return <div data-drawn />;
  },
}));

const KEY = "table.orders.country.by";
type Row = [string, number | null, number | null];
/** Net sales and the return rate this period, and a year earlier, by split. */
const DATA: Record<string, { now: Row[]; before: Row[] }> = {
  "orders.country": {
    now: [
      ["Denmark", 1200, 0.1],
      ["Sweden", 900, 0.2],
      ["Malta", 30, 0.1],
    ],
    before: [
      ["Denmark", 1000, 0.12],
      ["Sweden", 1000, 0.2],
      ["Malta", 5, 0.1],
      ["Norway", 400, 0.1],
    ],
  },
  "orders.campaign": {
    now: [["Spring", 500, 0.1]],
    before: [["Spring", 400, 0.1]],
  },
};
const answer = (fields: string[], records: unknown[][]) => ({
  columns: fields.map((name) => ({ name, semantic_type: null })),
  result: { fields, records },
  result_id: served.result,
  request_id: "reader-request",
  next_cursor: null,
  has_more: false,
  total_rows: records.length,
});
function answerTo({ filters }: Asked) {
  const asked = String(filters?.[KEY]);
  const split = asked in DATA ? asked : "orders.country";
  const { now: small, before } = DATA[split] ?? { now: [], before: [] };
  const times = served.large ? 100 : 1;
  const now = small.map(([name, sales, rate]): Row => [
    name,
    sales === null ? null : sales * times,
    rate,
  ]);
  const name = split.split(".")[1] ?? "";
  const metrics = ["net_sales", "return_rate"];
  return [
    {
      block: "0.0",
      part: "table",
      answer: {
        ...answer([name, ...metrics], now),
        table_layout: {
          dataset: "shop",
          key: split,
          fields: [
            { name: split, alias: name },
            ...metrics.map((each) => ({ name: each, alias: each })),
          ],
        },
      },
    },
    {
      block: "0.0",
      part: "table_comparison:shop",
      answer: {
        ...answer([name, ...metrics], before),
        ...(served.maskBefore && {
          masked_fields: [{ field: name, mask: "constant", tag: "private" }],
        }),
      },
    },
    {
      block: "0.0",
      part: "table_total:shop",
      answer: answer(metrics, [[2130 * times, 0.14]]),
    },
    {
      block: "0.0",
      part: "table_total_comparison:shop",
      answer: answer(metrics, [[2405, 0.14]]),
    },
    { done: true, queries: 4 },
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
}
afterEach(() => {
  close();
  vi.unstubAllGlobals();
  drawn.given.length = 0;
  drawn.quiet = false;
  served.asked.length = 0;
  served.maskBefore = false;
  served.large = false;
  served.records = undefined;
  served.reads = undefined;
  served.result = "result";
});

const country = {
  rows: "orders.country",
  button: "Country",
  link: "sales/[partner]",
  dataset: "shop",
};
const TABLE = {
  rows: "orders.country",
  link: "sales/[partner]",
  dataset: "shop",
  splits: [
    country,
    { rows: "orders.campaign", button: "Campaign", dataset: "shop" },
  ],
  columns: [
    {
      metric: "net_sales",
      dataset: "shop",
      change: "percent",
      change_min: 100,
    },
    { metric: "return_rate", dataset: "shop", change: "number" },
  ],
  totals: true,
  search: true,
};
const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 8; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });
const open = async (
  search = "",
  table: Record<string, unknown> = TABLE,
  filters = PAGE.filters,
  page: Partial<Page> = {},
) => {
  const metric = (label: string, format: string, direction: string) => ({
    label,
    format,
    tags: ["unit:money", "rollup:sum", `direction:${direction}`],
    values: { date: "orders.ordered_at" },
  });
  const opened = await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      days: OVER,
      filters,
      metric_descriptors: {
        viewer: "person:viewer",
        items: {
          "shop.net_sales": metric("Net sales", "#,##0", "higher_is_better"),
          "shop.return_rate": {
            ...metric("Return rate", "0.0%", "lower_is_better"),
            tags: ["rollup:ratio", "direction:lower_is_better"],
          },
        },
      },
      sections: [{ blocks: [{ table }] }],
      ...page,
    } as unknown as Page);
    client.setQueryData(viewsQuery(PAGE.path).queryKey, {
      views: [
        {
          id: "saved",
          created_at: "2026-01-01T00:00:00Z",
          page_path: PAGE.path,
          name: "Campaigns",
          search_params: { [KEY]: "orders.campaign" },
        },
      ],
    });
    for (const name of ["read", "table", "records"])
      client.setQueryDefaults(["pages", name], { enabled: true });
  });
  await settle();
  return opened;
};
const splits = () => [
  ...document.querySelectorAll<HTMLButtonElement>("[data-table-splits] button"),
];
const press = async (name: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (each) => each.textContent === name,
  );
  if (found === undefined) throw new Error(`no button ${name}`);
  act(() => {
    found.click();
  });
  await settle();
};
const headings = () =>
  [...document.querySelectorAll("thead th")].map((each) => each.textContent);
/** Each row as its cells read, what only a screen reader hears left out. */
const rows = () =>
  [...document.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => {
      const copy = cell.cloneNode(true) as HTMLElement;
      copy.querySelectorAll(".sr-only, .data-label").forEach((each) => {
        each.remove();
      });
      return copy.textContent;
    }),
  );

it("opens on the first split with each column's change beside it", async () => {
  await open();
  expect(splits().map((each) => each.textContent)).toEqual([
    "Country",
    "Campaign",
  ]);
  expect(splits().map((each) => each.ariaPressed)).toEqual(["true", "false"]);
  expect(headings()).toEqual([
    "Country",
    "Net sales",
    "vs prior period",
    "Return rate",
    "vs prior period",
  ]);
  // Each change names its metric to a screen reader and on hover.
  expect(
    [...document.querySelectorAll("thead th button")].map((each) => [
      each.getAttribute("aria-label"),
      each.getAttribute("title"),
    ]),
  ).toEqual([
    [null, null],
    [null, null],
    [
      "Net sales vs prior period",
      "Net sales vs prior period. A percentage shows where the comparison period has at least 100.",
    ],
    [null, null],
    ["Return rate vs prior period", "Return rate vs prior period"],
  ]);
  // A change sits where its column's text-align puts it, as the header does.
  expect(
    document.querySelector("tbody [data-table-change]")?.className,
  ).not.toMatch(/(?:^|\s)block(?:\s|$)|text-right/u);
  expect(rows()).toEqual([
    // A rate moves in points. Its fall is the better way.
    ["Denmark", "1,200", "↑ 20.0%", "10.0%", "↓ 2.0 pp"],
    ["Sweden", "900", "↓ 10.0%", "20.0%", "0.0 pp"],
    // Under change_min in the comparison period: no percent to show.
    ["Malta", "30", "-", "10.0%", "0.0 pp"],
    // Nothing this period, so its sales are 0 and its rate has no value.
    ["Norway", "0", "↓ 100.0%", "–", "-"],
    ["Total", "2,130", "↓ 11.4%", "14.0%", "0.0 pp"],
  ]);
  const outcomes = [
    ...document.querySelectorAll<HTMLElement>("[data-table-change]"),
  ].map((each) => each.dataset.outcome);
  expect(outcomes.slice(0, 2)).toEqual(["better", "better"]);
  expect(served.asked).toHaveLength(1);
});

it("refuses a single dataset comparison on a masked key before displaying or exporting rows", async () => {
  served.maskBefore = true;
  await open(`?${KEY}=orders.campaign`);
  expect(document.body.textContent).toContain("row key is masked");
  expect(rows()).toEqual([]);
  expect(document.querySelector("a[download]")).toBeNull();
});

it("reads the split a reader presses alone, and puts it in the address", async () => {
  const { router } = await open(
    "?table.0.0.search=den&table.0.0.page=0&table.0.0.sort=net_sales&table.0.0.direction=asc",
  );
  await press("Campaign");
  expect(served.asked.slice(1)).toEqual([
    expect.objectContaining({
      filters: { [KEY]: "orders.campaign" },
      blocks: ["0.0"],
    }),
  ]);
  expect(headings()[0]).toBe("Campaign");
  expect(rows()[0]?.slice(0, 3)).toEqual(["Spring", "500", "↑ 25.0%"]);
  expect(document.querySelector("tbody a")).toBeNull();
  // The sort by a number carries over; the search was of the countries.
  expect(router.state.location.search).toMatchObject({
    [KEY]: "orders.campaign",
    "table.0.0.sort": "net_sales",
  });
  expect(router.state.location.search).not.toHaveProperty("table.0.0.search");
  await press("Country");
  expect(served.asked).toHaveLength(2);
  expect(router.state.location.search).not.toHaveProperty(KEY);
});

it("clears this table's search and row sort on a saved split and restores the bookmark on Back", async () => {
  const { router } = await open(
    "?table.0.0.search=den&table.0.0.sort=orders.country&table.0.0.direction=asc",
  );
  await press("Campaigns");
  expect(rows()[0]?.[0]).toBe("Spring");
  expect(router.state.location.search["table.0.0.search"]).toBeUndefined();
  expect(router.state.location.search["table.0.0.sort"]).toBeUndefined();
  act(() => {
    router.history.back();
  });
  await settle();
  expect(rows()[0]?.[0]).toBe("Denmark");
  expect(router.state.location.search["table.0.0.search"]).toBe("den");
});

it("restores a saved grouping on a dashboard without any page filters", async () => {
  const { router } = await open("", TABLE, []);
  await press("Campaigns");
  expect(router.state.location.search[KEY]).toBe("orders.campaign");
  expect(headings()[0]).toBe("Campaign");
  await press("Default");
  expect(router.state.location.search[KEY]).toBeUndefined();
  expect(headings()[0]).toBe("Country");
});

it("opens a shared address on its split, and on the first for one it does not offer", async () => {
  await open(`?${KEY}=orders.campaign`);
  expect(served.asked).toHaveLength(1);
  expect(served.asked[0]).toMatchObject({
    filters: { [KEY]: "orders.campaign" },
  });
  expect(splits()[1]?.ariaPressed).toBe("true");
  close();
  await open(`?${KEY}=orders.postcode`);
  expect(headings()[0]).toBe("Country");
});

it("sorts by a change with the rows that show none last, both ways", async () => {
  await open("", { ...TABLE, sort: "net_sales.change" });
  const names = () => rows().map(([name]) => name);
  expect(names()).toEqual(["Denmark", "Sweden", "Norway", "Malta", "Total"]);
  await press("vs prior period");
  expect(names()).toEqual(["Norway", "Sweden", "Denmark", "Malta", "Total"]);
});

it("shows no change and no second name where the page compares with nothing", async () => {
  await open(
    "?compare=none&table.0.0.sort=net_sales.change&table.0.0.direction=asc",
    { ...TABLE, sort: "net_sales.change" },
  );
  expect(headings()).toEqual(["Country", "Net sales", "Return rate"]);
  expect(rows()).toHaveLength(4);
  expect(rows()[0]?.[0]).toBe("Denmark");
});

it("offers no buttons for one split", async () => {
  await open("", { ...TABLE, splits: [country] });
  expect(splits()).toEqual([]);
  expect(headings()[0]).toBe("Country");
});

type Drawn = {
  data: {
    rows: Record<string, unknown>[];
    columns: { name: string; kind: string; heading: string }[];
    totals?: Record<string, unknown>;
    csv: string;
  };
  chosen: Record<string, unknown>;
  choices: Record<string, { options?: { value: string }[] }>;
  choose: (name: string, value: unknown) => string | undefined;
  pending: boolean;
  figures: object;
  parameter: object | null;
  inputs: object;
};
const lastDrawn = () => drawn.given.at(-1) as Drawn;
/** Drawn by a script that listens, and by one written before it could. */
const DRAW = {
  draw: "bars",
  code: { text: "draw(Anfra.block); mb.onData(draw);" },
};
const DEAF = { draw: "bars", code: { text: "draw(Anfra.block);" } };

it("draws a table's marks by its script inside the table, which keeps its switches, search and change", async () => {
  await open("", { ...TABLE, ...DRAW });
  // The table's own controls and Total row stand around the drawing; its other
  // rows do not.
  expect(splits().map((each) => each.textContent)).toEqual([
    "Country",
    "Campaign",
  ]);
  expect(
    document.querySelector("[data-block=table] input[type=search]"),
  ).not.toBeNull();
  expect(
    document.querySelector("[data-block=table] [data-drawn]"),
  ).not.toBeNull();
  expect(rows().map(([name]) => name)).toEqual(["Total"]);
  const first = lastDrawn();
  expect(first.chosen).toMatchObject({ split: "orders.country" });
  expect(first.choices.split?.options?.map((each) => each.value)).toEqual([
    "orders.country",
    "orders.campaign",
  ]);
  // Every row, in the table's order, with each metric's change on last year.
  expect(first.data.rows.map((row) => row["orders.country"])).toEqual([
    "Denmark",
    "Sweden",
    "Malta",
    "Norway",
  ]);
  expect(
    first.data.columns.filter((each) => each.kind === "change"),
  ).toHaveLength(2);
  expect(first.data.totals).toBeDefined();
  // A table with a change and a total has no one stored result: the drawing
  // gets the rows it shows, written out.
  expect(decodeURIComponent(first.data.csv)).toMatch(
    /^data:text\/csv;charset=utf-8,.*Denmark/su,
  );
  // A choice made on the drawing is the table's own, in its address.
  act(() => {
    expect(first.choose("split", "orders.campaign")).toBeUndefined();
  });
  await settle();
  expect(
    splits().find((each) => each.getAttribute("aria-pressed") === "true")
      ?.textContent,
  ).toBe("Campaign");
  expect(lastDrawn().data.rows.map((row) => row["orders.campaign"])).toEqual([
    "Spring",
  ]);
  expect(first.choose("colour", "red")).toBe(
    'This block offers no choice "colour"; it offers split, sort, direction.',
  );
  expect(first.choose("split", "orders.city")).toBe(
    '"orders.city" is not one of the values split takes.',
  );
});

type Described = {
  name: string;
  kind: string;
  heading: string;
  full_name?: string;
  format?: string | null;
  unit?: string | null;
  rollup?: string | null;
  direction?: string | null;
  adds_up?: boolean;
  field?: string;
};
const columnsDrawn = () => lastDrawn().data.columns as Described[];
const countries = () =>
  lastDrawn().data.rows.map((row) => row["orders.country"]);

it("gives a drawn table's columns their names and what kind of number each is, though the page names none", async () => {
  // No `label:` on either column: the names come from the metrics.
  await open("", { ...TABLE, ...DRAW });
  const [country, sales, salesChange, rate] = columnsDrawn();
  expect(country).toMatchObject({
    kind: "dimension",
    heading: "Country",
    field: "orders.country",
  });
  expect(sales).toMatchObject({
    name: "net_sales",
    heading: "Net sales",
    full_name: "Net sales",
    format: "#,##0",
    unit: "money",
    rollup: "sum",
    direction: "higher_is_better",
    adds_up: true,
  });
  expect(salesChange?.kind).toBe("change");
  // A rate compares across groups of any size and never adds up.
  expect(rate).toMatchObject({
    name: "return_rate",
    heading: "Return rate",
    format: "0.0%",
    rollup: "ratio",
    direction: "lower_is_better",
    adds_up: false,
  });
  // The frame is handed each metric's format, to write numbers as the table does.
  const figures = (
    drawn.given.at(-1) as unknown as {
      figures: { formats: Record<string, string | null> };
    }
  ).figures;
  expect(figures.formats).toEqual({
    net_sales: "#,##0",
    return_rate: "0.0%",
  });
  // What a script written before these fields read is still there.
  expect(Object.keys(lastDrawn().data)).toEqual(
    expect.arrayContaining(["rows", "columns", "totals", "csv"]),
  );
});

it("hands a drawing its rows in the order the table shows them: the default, the page's sort and the reader's", async () => {
  // A metric opens high to low.
  await open("", { ...TABLE, ...DRAW });
  expect(countries()).toEqual(["Denmark", "Sweden", "Malta", "Norway"]);
  expect(lastDrawn().chosen).toMatchObject({
    sort: "net_sales",
    direction: "desc",
  });
  drawn.given.length = 0;
  close();
  // The page's own sort, ascending, as the table writes it: Norway has no figure now.
  await open("", { ...TABLE, ...DRAW, sort: "net_sales", direction: "asc" });
  expect(countries()).toEqual(["Norway", "Malta", "Sweden", "Denmark"]);
  drawn.given.length = 0;
  close();
  // The reader's chosen sort beats the page's.
  await open("?table.0.0.sort=return_rate&table.0.0.direction=desc", {
    ...TABLE,
    ...DRAW,
    sort: "net_sales",
    direction: "asc",
  });
  expect(lastDrawn().chosen).toMatchObject({
    sort: "return_rate",
    direction: "desc",
  });
  expect(countries()[0]).toBe("Sweden");
  // A dimension opens A to Z.
  drawn.given.length = 0;
  close();
  await open("", { ...TABLE, ...DRAW, sort: "orders.country" });
  expect(countries()).toEqual(["Denmark", "Malta", "Norway", "Sweden"]);
});

const stale = () => document.querySelector("[data-table-stale]");

it("keeps the last drawing, marked as the old one, while another split is read", async () => {
  await open("", { ...TABLE, ...DRAW });
  const mark = document.querySelector("[data-drawn]");
  expect(stale()).toBeNull();
  const read = Promise.withResolvers<undefined>();
  served.reads = read.promise;
  act(() => {
    lastDrawn().choose("split", "orders.campaign");
  });
  await settle();
  // The same place in the page, so the frame does not load again.
  expect(document.querySelector("[data-drawn]")).toBe(mark);
  const kept = lastDrawn();
  expect(kept.pending).toBe(true);
  expect(kept.chosen).toMatchObject({ split: "orders.campaign" });
  // The old answer whole, with the inputs it was read under.
  expect(kept.inputs).toMatchObject({ rows: "orders.country" });
  expect(countries()).toEqual(["Denmark", "Sweden", "Malta", "Norway"]);
  expect(stale()?.getAttribute("aria-busy")).toBe("true");
  expect(document.body.textContent).toContain("Loading the table");
  // A desktop width draws the download's menu as a panel.
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-download]")?.click();
  });
  await settle();
  expect(
    document.querySelector<HTMLButtonElement>("button[data-csv]")?.disabled,
  ).toBe(true);
  read.resolve(undefined);
  await settle();
  expect(document.querySelector("[data-drawn]")).toBe(mark);
  expect(stale()).toBeNull();
  expect(lastDrawn().pending).toBe(false);
  expect(lastDrawn().data.rows.map((row) => row["orders.campaign"])).toEqual([
    "Spring",
  ]);
});

it("opens no row of the last split while another one is read", async () => {
  const breakdown = { by: "orders.city", kind: "one" };
  await open("", {
    ...TABLE,
    ...DRAW,
    breakdown,
    splits: TABLE.splits.map((split) => ({ ...split, breakdown })),
  });
  served.reads = new Promise(() => undefined);
  act(() => {
    lastDrawn().choose("split", "orders.campaign");
  });
  await settle();
  expect(countries()).toContain("Denmark");
  let refused: string | undefined;
  act(() => {
    refused = lastDrawn().choose("open", "Denmark");
  });
  await settle();
  expect(refused).toBe(
    "These rows are of another split. Open a row once the new ones are drawn.",
  );
  expect(lastDrawn().chosen.open).toEqual([]);
});

it("opens no row's menu of the last split while another one is read", async () => {
  const metric = {
    label: null,
    format: "#,##0",
    tags: [],
    values: { date: "orders.ordered_at" },
    row: { own: true, listed: true },
  };
  await open("", { ...TABLE, ...DRAW }, PAGE.filters, {
    metric_descriptors: {
      viewer: "person:viewer",
      items: { "shop.net_sales": metric, "shop.return_rate": metric },
    },
  });
  const menu = () => {
    let opened: boolean | undefined;
    act(() => {
      const { menu: ask } = lastDrawn() as unknown as DrawnMenus;
      opened = ask?.("Denmark", { x: 10, y: 10 }, null, () => undefined);
    });
    return opened;
  };
  expect(menu()).toBe(true);
  served.reads = new Promise(() => undefined);
  act(() => {
    lastDrawn().choose("split", "orders.campaign");
  });
  await settle();
  // The old rows stand in the drawing, and their filters are the old split's.
  expect(countries()).toContain("Denmark");
  expect(menu()).toBe(false);
});

it("gives a script that names mb.onData and never calls it what one that does not listen gets", async () => {
  drawn.quiet = true;
  await open("", {
    ...TABLE,
    ...DEAF,
    code: { text: "// Later: mb.onData(draw).\ndraw(Anfra.block);" },
  });
  const guessed = lastDrawn();
  expect(guessed.choices).toHaveProperty("sort");
  act(() => {
    (guessed as unknown as Drawing).onListening(false);
  });
  await settle();
  const told = lastDrawn();
  close();
  drawn.given.length = 0;
  await open("", { ...TABLE, ...DEAF });
  const before = lastDrawn();
  for (const same of ["data", "chosen", "choices", "figures"] as const)
    expect(told[same]).toEqual(before[same]);
  expect(told.choices).toEqual({});
});

it("keeps no drawing across a change of reader", async () => {
  const { client } = await open("", { ...TABLE, ...DRAW });
  expect(document.querySelector("[data-drawn]")).not.toBeNull();
  served.reads = new Promise(() => undefined);
  const me = client.getQueryData(meQuery.queryKey);
  if (me === undefined) throw new Error("The test needs a viewer");
  act(() => {
    client.setQueryData(meQuery.queryKey, { ...me, id: "other-person" });
  });
  await settle();
  expect(document.querySelector("[data-drawn]")).toBeNull();
  expect(document.body.textContent).toContain("Loading the table");
});

it("hands a sort and a search over with everything the frame starts from unchanged", async () => {
  await open("", { ...TABLE, ...DRAW });
  const first = lastDrawn();
  act(() => {
    first.choose("sort", "return_rate");
  });
  await settle();
  const sorted = lastDrawn();
  expect(sorted.data).not.toBe(first.data);
  expect(sorted.chosen).toMatchObject({ sort: "return_rate" });
  for (const same of ["figures", "parameter", "inputs", "choose"] as const)
    expect(sorted[same]).toBe(first[same]);
});

it("shows a drawn table's Total row and sort control as the table's own", async () => {
  await open("", { ...TABLE, ...DRAW, sortable: true });
  const total = document.querySelector("[data-block=table] table");
  expect(total?.getAttribute("aria-label")).toBe("Total");
  expect(rows()).toEqual([["Total", "2,130", "↓ 11.4%", "14.0%", "0.0 pp"]]);
  const sort = document.querySelector<HTMLSelectElement>(
    "select[aria-label='Sort rows']",
  );
  expect(sort?.closest("label")?.className).not.toContain("hidden");
  expect([...(sort?.options ?? [])].map(({ value }) => value)).toEqual([
    "",
    "orders.country",
    "net_sales",
    "net_sales.change",
    "return_rate",
    "return_rate.change",
  ]);
  await press("Descending");
  expect(countries()).toEqual(["Norway", "Malta", "Sweden", "Denmark"]);
});

it.each([
  ["the table itself short", {}, /^213[kK]$/u],
  ["the Total beside a drawing whole", DRAW, /^213,000$/u],
])("writes %s", async (_, draw, total) => {
  served.large = true;
  await open("", { ...TABLE, ...draw });
  const [name, sales] = rows().at(-1) ?? [];
  expect(name).toBe("Total");
  expect(sales).toMatch(total);
  // The script reads whole numbers, and nothing of how the table writes.
  if (drawn.given.length === 0) return;
  expect(lastDrawn().data.rows[0]?.net_sales).toBe(120_000);
  expect(lastDrawn().data).not.toHaveProperty("short", expect.anything());
});

const NOTES = {
  rows: "orders.country",
  dataset: "shop",
  columns: [
    { metric: "net_sales", dataset: "shop" },
    { record: "note", show: "latest" },
    { record: "note", show: "count" },
  ],
  ...DRAW,
};

it("draws a table's record columns, and says so while they are read", async () => {
  const read = Promise.withResolvers<unknown>();
  served.records = read.promise;
  await open("", NOTES);
  // Empty cells of records still read are not records that are not there.
  expect(lastDrawn().pending).toBe(true);
  read.resolve({
    records: [
      { ...record("older", "2026-11-20", "Older"), key: "Denmark" },
      { ...record("latest", "2026-11-24", "Latest"), key: "Denmark" },
    ],
  });
  await settle();
  expect(lastDrawn().pending).toBe(false);
  expect(lastDrawn().data.rows[0]).toMatchObject({
    "orders.country": "Denmark",
    net_sales: 1200,
    "record:note": "Latest",
    "record:note_count": 2,
  });
  expect(lastDrawn().data.rows[1]).toMatchObject({
    "record:note": "",
    "record:note_count": 0,
  });
});

it("keeps the page's own download state, its read's key and reader, out of a script's data", async () => {
  // A table whose rows came without a stored result: the page writes the CSV.
  served.result = null;
  await open("", { ...NOTES, columns: NOTES.columns.slice(0, 1) });
  const { data } = lastDrawn();
  expect(decodeURIComponent(data.csv)).toMatch(
    /^data:text\/csv;charset=utf-8,.*Denmark/su,
  );
  const given = JSON.stringify(data);
  expect(given).not.toContain("person:viewer");
  expect(given).not.toContain("reader-request");
  // One the server holds is a link.
  served.result = "stored";
  close();
  await open("", { ...NOTES, columns: NOTES.columns.slice(0, 1) });
  expect(lastDrawn().data.csv).toBe("/api/v1/query-results/stored.csv");
});

/** What stands in the block beside the drawing, as a reader finds it. */
const surroundings = () => {
  const block = document.querySelector("[data-block=table]");
  return {
    text: block?.textContent,
    controls: [...(block?.querySelectorAll("button, a, select, input") ?? [])]
      .map((each) => each.getAttribute("aria-label") ?? each.textContent)
      // The page's own, on every block of any kind.
      .filter((name) => name !== "Add table to Your space"),
    tables: block?.querySelectorAll("table").length,
  };
};
const ALONE = {
  text: "",
  controls: ["Download", "View large"],
  tables: 0,
};

it.each([false, true])(
  "puts nothing but the download, the page's hint and the large view around a script that does not listen (totals: %s)",
  async (totals) => {
    await open("?table.0.0.sort=return_rate&table.0.0.search=malta", {
      ...TABLE,
      ...DEAF,
      totals,
      hint: "How to read it",
    });
    expect(surroundings()).toEqual({
      ...ALONE,
      text: "How to read it",
      controls: ["Download", "About this table", "View large"],
    });
    // It is given its answer as it was read, whatever the address holds of
    // controls it does not have.
    expect(countries()).toEqual(["Denmark", "Sweden", "Malta", "Norway"]);
    expect(lastDrawn().chosen).toEqual({});
    expect(lastDrawn().choices).toEqual({});
    expect(lastDrawn().choose("sort", "net_sales")).toBe(
      "A table takes choices from a script that listens with mb.onData(draw).",
    );
  },
);

it.each([
  [undefined, false],
  [false, false],
  [true, true],
])(
  "gives a drawn table a Sort by only when the page asks (sortable: %s)",
  async (sortable, offered) => {
    await open("", { ...TABLE, ...DRAW, totals: true, sortable });
    const { controls } = surroundings();
    expect(controls.includes("Sort rows")).toBe(offered);
    // The Total row's headings name the columns and sort nothing.
    expect(controls.filter((name) => name.startsWith("Sort by "))).toEqual([]);
  },
);

it.each([
  ["", undefined],
  ["?table.0.0.search=malta", "1 row"],
])(
  "counts the rows beside a drawing only for a search (%s)",
  async (search, count) => {
    await open(search, { ...TABLE, ...DRAW, totals: true });
    expect(surroundings().controls).toContain("Search rows");
    const said = [...document.querySelectorAll("[data-block=table] p")].map(
      (each) => each.textContent,
    );
    expect(said.find((text) => /^\d+ rows?$/u.test(text))).toBe(count);
  },
);

it("reads its script's text for a guess alone: the controls wait for the frame, and keep their room", async () => {
  drawn.quiet = true;
  await open("", { ...TABLE, ...DRAW });
  const frame = document.querySelector("[data-drawn]");
  const unseen = () =>
    document.querySelector("input[type=search]")?.closest(".invisible");
  expect(unseen()).not.toBeNull();
  expect(
    document.querySelector("[data-block=table] table")?.closest(".invisible"),
  ).not.toBeNull();
  expect(lastDrawn().choose("sort", "net_sales")).toBe(
    "A table takes choices from a script that listens with mb.onData(draw).",
  );
  const { onListening } = lastDrawn() as unknown as Drawing;
  // It drew and said nothing: the room goes.
  act(() => {
    onListening(false);
  });
  expect(surroundings()).toEqual(ALONE);
  // It says so late, and once is enough.
  act(() => {
    onListening(true);
  });
  act(() => {
    onListening(false);
  });
  expect(unseen()).toBeNull();
  expect(surroundings().controls).toContain("Search rows");
  expect(surroundings().tables).toBe(1);
  expect(document.querySelector("[data-drawn]")).toBe(frame);
});

it("gives a script that turns out to listen the table's rows and choices in place", async () => {
  drawn.quiet = true;
  await open("", { ...TABLE, ...DEAF, sort: "net_sales", direction: "asc" });
  const frame = document.querySelector("[data-drawn]");
  expect(surroundings()).toEqual(ALONE);
  expect(countries()[0]).toBe("Denmark");
  act(() => {
    (lastDrawn() as unknown as Drawing).onListening(true);
  });
  expect(countries()).toEqual(["Norway", "Malta", "Sweden", "Denmark"]);
  expect(lastDrawn().chosen).toMatchObject({ sort: "net_sales" });
  expect(surroundings().controls).toContain("Search rows");
  expect(document.querySelector("[data-drawn]")).toBe(frame);
});

it("leaves an empty answer and its records to a script that does not listen", async () => {
  const read = Promise.withResolvers<unknown>();
  served.records = read.promise;
  await open("", { ...NOTES, ...DEAF });
  // It draws once, with its records, not first without.
  expect(drawn.given).toEqual([]);
  read.resolve({ records: [] });
  await settle();
  expect(lastDrawn().data.rows[0]).toMatchObject({ "record:note_count": 0 });
  close();
  const { now, before } = DATA["orders.country"] ?? { now: [], before: [] };
  DATA["orders.country"] = { now: [], before: [] };
  try {
    drawn.given.length = 0;
    await open("", { ...TABLE, ...DEAF });
    expect(countries()).toEqual([]);
    close();
    drawn.given.length = 0;
    await open("", { ...TABLE, ...DRAW });
    expect(drawn.given).toEqual([]);
    expect(document.body.textContent).toContain("Nothing in this period");
  } finally {
    DATA["orders.country"] = { now, before };
  }
});
