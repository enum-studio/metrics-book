import type { QueryClient } from "@tanstack/react-query";
import { act, useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { tableQuery } from "./blocks/table/data";
import { inputsOf } from "./blocks/types";
import { pageQuery, type Page } from "./data";
import { pageFilters, type FilterSearch } from "./filters";
import { close, openAt, PAGE, seedRead, SHELL, TODAY } from "./test-open";

/** The rows a drawn table hands its script, each time it draws. */
const drawn = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("./blocks/drawn-marks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./blocks/drawn-marks")>()),
  // Says what the frame says of its script.
  DrawnMarks({
    script,
    data,
    onListening,
  }: {
    script: string;
    data: { rows: unknown[] };
    onListening: (listens: boolean) => void;
  }) {
    drawn.rows = data.rows;
    useEffect(() => {
      onListening(script.includes("mb.onData"));
    }, [script, onListening]);
    return <div data-drawn />;
  },
}));

type Section = Page["sections"][number];
type Answer = Awaited<
  ReturnType<NonNullable<ReturnType<typeof tableQuery>["queryFn"]>>
>;

const STATEMENT: Section = { blocks: [{ statement: { size: "a4" } }] };
const table = (rows: string) => ({
  rows: `shop.${rows}`,
  columns: [
    { metric: "orders", dataset: "shop", label: "Orders" },
    { metric: "returns", dataset: "shop", label: "Returns" },
    { metric: "net_sales", dataset: "shop", label: "Net sales" },
  ],
});
/** A section with one table, named after the field its rows are read by. */
const section = (title: string): Section => ({
  title,
  blocks: [{ table: table(title.toLowerCase()) }],
});
const page = (...sections: Section[]): Page => ({
  ...PAGE,
  exports: ["present", "pdf"],
  sections,
});
const rowsOf = (name: string, rows: Record<string, unknown>[]) =>
  ({
    rows,
    key: `shop.${name}`,
    types: {},
    data: { columns: [], rows: [] },
    formats: {},
    csv: "/api/v1/query-results/result.csv",
    capped: false,
  }) as unknown as Answer;
const FULL = (name: string) =>
  rowsOf(name, [
    { [`shop.${name}`]: "One", orders: 4, returns: 1, net_sales: 90 },
  ]);
const NONE = (name: string) => rowsOf(name, []);

/** Each page's read is seeded once: a second seed is a new read, which the first's answers do not belong to. */
const reads = new WeakMap<
  QueryClient,
  Map<string, ReturnType<typeof seedRead>>
>();
function readOf(client: QueryClient, filters: FilterSearch) {
  const seeded =
    reads.get(client) ?? new Map<string, ReturnType<typeof seedRead>>();
  reads.set(client, seeded);
  const key = JSON.stringify(filters);
  const part = seeded.get(key) ?? seedRead(client, { filters });
  seeded.set(key, part);
  return part;
}

/** Where the open page keeps the table of the section at `at`. */
function tableKey(
  client: QueryClient,
  of: Page,
  at: number,
  search: FilterSearch = {},
) {
  const block = of.sections[at]?.blocks[0]?.["table"];
  if (block === undefined) throw new Error("No table there");
  const inputs = inputsOf(block);
  const filters = pageFilters(SHELL.filters, search, {
    today: TODAY,
    weekStarts: "monday",
  });
  const part = readOf(client, search);
  return tableQuery(
    // A drawn block's inputs say which block it is (PageBlock).
    inputs.draw === undefined ? inputs : { ...inputs, block: "table" },
    filters,
    null,
    undefined,
    "person:viewer",
    undefined,
    part(`${String(at)}.0`, "table"),
  ).queryKey;
}
/** Answers the tables of a page, by their section's place in the file; one left out still loads. */
const answers =
  (
    of: Page,
    given: Record<number, Answer | ApiError>,
    search: FilterSearch = {},
  ) =>
  (client: QueryClient) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, of);
    for (const [at, answer] of Object.entries(given)) {
      const queryKey = tableKey(client, of, Number(at), search);
      if (answer instanceof ApiError)
        client.getQueryCache().build(client, { queryKey }).setState({
          status: "error",
          error: answer,
          errorUpdateCount: 1,
          errorUpdatedAt: Date.now(),
        });
      else client.setQueryData(queryKey, answer);
    }
  };

const sections = () => [
  ...document.querySelectorAll<HTMLElement>(".block-stack > section"),
];
/** The titles the reader sees, in the order the numbers count them; the statement draws a heading of its own. */
const seen = () =>
  sections()
    .filter(
      (each) =>
        !each.hidden &&
        !each.hasAttribute("data-section-held") &&
        each.querySelector(".statement") === null,
    )
    .flatMap((each) => each.querySelector("h2")?.textContent ?? []);
const closing = () =>
  document.querySelector("[data-sections-empty]")?.textContent;
const reading = () =>
  document.querySelector(".block-stack > [data-loading]")?.textContent;
afterEach(close);

const REPORT = page(
  STATEMENT,
  section("Visits"),
  section("Passes"),
  section("Classes"),
  section("Lockers"),
);

it("leaves out the empty sections of a page with a statement and names them in one line after the last", async () => {
  await openAt(
    "/pages/sales/overview",
    answers(REPORT, {
      1: FULL("visits"),
      2: NONE("passes"),
      3: FULL("classes"),
      4: NONE("lockers"),
    }),
  );
  expect(seen()).toEqual(["Visits", "Classes"]);
  // Not drawn at all, so the page's counter gives them no number.
  expect(sections().map((each) => each.hidden)).toEqual([
    false,
    false,
    true,
    false,
    true,
  ]);
  expect(closing()).toBe("Nothing in this period: Passes, Lockers");
  expect(
    document
      .querySelector(".block-stack")
      ?.lastElementChild?.matches("[data-sections-empty]"),
  ).toBe(true);
});

it("reads rows without one value as empty", async () => {
  await openAt(
    "/pages/sales/overview",
    answers(REPORT, {
      1: FULL("visits"),
      2: rowsOf("passes", [
        { "shop.passes": "One", orders: null, returns: null, net_sales: null },
      ]),
      3: rowsOf("classes", [
        { "shop.classes": "One", orders: 0, returns: null, net_sales: null },
      ]),
      4: FULL("lockers"),
    }),
  );
  expect(seen()).toEqual(["Visits", "Classes", "Lockers"]);
  expect(closing()).toBe("Nothing in this period: Passes");
});

it("keeps a table whose column is all zeros, which only paper may leave out", async () => {
  const report = page(STATEMENT, section("Visits"), {
    title: "Passes",
    blocks: [
      {
        table: {
          rows: "shop.passes",
          columns: [
            { metric: "orders", dataset: "shop", hide_when_all_zero: true },
          ],
        },
      },
    ],
  });
  await openAt(
    "/pages/sales/overview",
    answers(report, {
      1: FULL("visits"),
      2: rowsOf("passes", [{ "shop.passes": "One", orders: 0 }]),
    }),
  );
  expect(seen()).toEqual(["Visits", "Passes"]);
  expect(closing()).toBeUndefined();
});

it("keeps a table that reads all dates, which is not empty in this period", async () => {
  const report = page(STATEMENT, section("Visits"), {
    title: "Passes",
    blocks: [{ table: { ...table("passes"), period: false } }],
  });
  await openAt(
    "/pages/sales/overview",
    answers(report, { 1: FULL("visits"), 2: NONE("passes") }),
  );
  expect(seen()).toEqual(["Visits", "Passes"]);
  expect(sections()[2]?.textContent).toContain("No rows across all dates.");
  expect(closing()).toBeUndefined();
});

it("leaves the closing line where it is while a table reads another split", async () => {
  const report = page(
    STATEMENT,
    {
      title: "Visits",
      blocks: [
        {
          table: {
            ...table("visits"),
            splits: [
              { rows: "shop.visits", button: "Day" },
              { rows: "shop.stores", button: "Store" },
            ],
          },
        },
      ],
    },
    section("Passes"),
  );
  await openAt(
    "/pages/sales/overview",
    answers(report, { 1: FULL("visits"), 2: NONE("passes") }),
  );
  expect(closing()).toBe("Nothing in this period: Passes");
  await act(async () => {
    [...document.querySelectorAll("button")]
      .find((each) => each.textContent === "Store")
      ?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // Nothing answers the other split here, so the table waits for it.
  expect(sections()[1]?.querySelector("[data-loading]")).not.toBeNull();
  expect(seen()).toEqual(["Visits"]);
  expect(closing()).toBe("Nothing in this period: Passes");
  expect(reading()).toBeUndefined();
});

it("says nothing when every section has something", async () => {
  const report = page(STATEMENT, section("Visits"));
  await openAt("/pages/sales/overview", answers(report, { 1: FULL("visits") }));
  expect(seen()).toEqual(["Visits"]);
  expect(closing()).toBeUndefined();
});

it("keeps a section that failed or that the reader may not see, with its message", async () => {
  await openAt(
    "/pages/sales/overview",
    answers(REPORT, {
      1: new ApiError(503, "unavailable", "No answer"),
      2: new ApiError(403, "forbidden", "You may not read this metric."),
      3: {
        ...NONE("classes"),
        dataset: "shop",
        withheld: [
          {
            dataset: "shop",
            name: "net_sales",
            error: {
              status: 403,
              code: "masked_field_use",
              message: "Masked.",
              value: "supplier_terms",
            },
          },
        ],
      },
      4: NONE("lockers"),
    }),
  );
  expect(seen()).toEqual(["Visits", "Passes", "Classes"]);
  expect(sections()[1]?.textContent).toContain("Not available right now");
  expect(sections()[2]?.querySelector("[data-refusal]")).not.toBeNull();
  expect(sections()[3]?.textContent).toContain("No rows in this period.");
  expect(closing()).toBe("Nothing in this period: Lockers");
});

it("keeps a section that is empty while a filter is set, and offers to clear it", async () => {
  await openAt(
    "/pages/sales/overview?country=DK",
    answers(
      REPORT,
      {
        1: FULL("visits"),
        2: NONE("passes"),
        3: FULL("classes"),
        4: NONE("lockers"),
      },
      { country: "DK" },
    ),
  );
  expect(seen()).toEqual(["Visits", "Passes", "Classes", "Lockers"]);
  expect(sections()[2]?.textContent).toContain("No data for these filters");
  expect(closing()).toBeUndefined();
});

it("leaves empty sections out for a period the reader chose, as for the page's own", async () => {
  const report = page(STATEMENT, section("Visits"), section("Passes"));
  await openAt(
    "/pages/sales/overview?period=last_month",
    answers(
      report,
      { 1: FULL("visits"), 2: NONE("passes") },
      { period: "last_month" },
    ),
  );
  expect(seen()).toEqual(["Visits"]);
  expect(closing()).toBe("Nothing in this period: Passes");
});

it("shows sections from the top as they answer, so nothing drawn moves", async () => {
  const { client } = await openAt(
    "/pages/sales/overview",
    answers(REPORT, { 2: NONE("passes"), 3: FULL("classes") }),
  );
  // The first table still loads: what is under it waits out of sight.
  expect(seen()).toEqual([]);
  expect(closing()).toBeUndefined();
  expect(reading()).toBe("Loading the rest of the report");
  const answer = (at: number, given: Answer) =>
    act(async () => {
      client.setQueryData(tableKey(client, REPORT, at), given);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  await answer(1, FULL("visits"));
  expect(seen()).toEqual(["Visits", "Classes"]);
  expect(closing()).toBeUndefined();
  expect(reading()).toBe("Loading the rest of the report");
  await answer(4, NONE("lockers"));
  expect(seen()).toEqual(["Visits", "Classes"]);
  expect(closing()).toBe("Nothing in this period: Passes, Lockers");
  expect(reading()).toBeUndefined();
});

it("keeps the page's sections until every one has answered for new dates", async () => {
  const report = page(
    STATEMENT,
    section("Visits"),
    section("Passes"),
    section("Classes"),
  );
  const { client, router } = await openAt(
    "/pages/sales/overview",
    answers(report, {
      1: FULL("visits"),
      2: NONE("passes"),
      3: FULL("classes"),
    }),
  );
  expect(seen()).toEqual(["Visits", "Classes"]);
  const search = { period: "last_month" };
  answers(report, { 1: NONE("visits"), 2: FULL("passes") }, search)(client);
  await act(() => router.navigate({ to: ".", search }));
  // Visits has nothing now and Passes has something, but Classes still loads.
  expect(seen()).toEqual(["Visits", "Classes"]);
  await act(async () => {
    client.setQueryData(tableKey(client, report, 3, search), FULL("classes"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(seen()).toEqual(["Passes", "Classes"]);
  expect(closing()).toBe("Nothing in this period: Visits");
});

it("keeps an empty section without a title, which the line could not name", async () => {
  const report = page(
    STATEMENT,
    { blocks: section("Visits").blocks },
    section("Passes"),
  );
  await openAt(
    "/pages/sales/overview",
    answers(report, { 1: NONE("visits"), 2: FULL("passes") }),
  );
  expect(sections()[1]?.hidden).toBe(false);
  expect(sections()[1]?.textContent).toContain("No rows in this period.");
  expect(closing()).toBeUndefined();
});

it("keeps every section of a page without a statement", async () => {
  const dashboard = page(section("Visits"), section("Passes"));
  await openAt(
    "/pages/sales/overview",
    answers(dashboard, { 0: FULL("visits"), 1: NONE("passes") }),
  );
  expect(seen()).toEqual(["Visits", "Passes"]);
  expect(sections()[1]?.textContent).toContain("Nothing to show");
  expect(closing()).toBeUndefined();
});

/** The table of a page whose rows miss a count, an amount, and both counts. */
const gaps = (report: Page, at: number) =>
  answers(report, {
    [at]: {
      ...rowsOf("visits", [
        { "shop.visits": "One", orders: 4, returns: null, net_sales: null },
        { "shop.visits": "Two", orders: null, returns: null, net_sales: 90 },
      ]),
      tags: {
        orders: ["unit:count", "rollup:sum"],
        returns: ["unit:count", "rollup:sum"],
        net_sales: ["unit:money", "rollup:sum"],
      },
    },
  });
const cells = () =>
  [...document.querySelectorAll("tbody tr")].map((row) =>
    [...row.children].slice(1).map((cell) => cell.textContent),
  );

it("shows 0 for a count that is missing beside another count, and no value for an amount", async () => {
  await openAt(
    "/pages/sales/overview",
    gaps(page(STATEMENT, section("Visits")), 1),
  );
  expect(cells()).toEqual([
    ["4", "0", "–"],
    ["–", "–", "90"],
  ]);
  // The mark is for the eye; a screen reader is told "No value".
  const empty = [...document.querySelectorAll("tbody td [aria-label]")];
  expect(empty.map((cell) => cell.getAttribute("aria-label"))).toEqual([
    "No value",
    "No value",
    "No value",
  ]);
});

it("shows 0 in the Total row for a count that is missing beside another", async () => {
  const report = page(STATEMENT, {
    title: "Visits",
    blocks: [{ table: { ...table("visits"), totals: true } }],
  });
  await openAt(
    "/pages/sales/overview",
    answers(report, {
      1: {
        ...rowsOf("visits", [
          { "shop.visits": "One", orders: 4, returns: null, net_sales: null },
        ]),
        totals: { orders: 4, returns: null, net_sales: null },
        tags: {
          orders: ["unit:count", "rollup:sum"],
          returns: ["unit:count", "rollup:sum"],
          net_sales: ["unit:money", "rollup:sum"],
        },
      },
    }),
  );
  const total = [...document.querySelectorAll("tr")].find((row) =>
    row.firstElementChild?.textContent.includes("Total"),
  );
  expect(
    [...(total?.children ?? [])].slice(1).map((cell) => cell.textContent),
  ).toEqual(["4", "0", ""]);
});

/** A table whose only count with a value stands beside one gap of each kind. */
const KINDS = {
  title: "Visits",
  blocks: [
    {
      table: {
        rows: "shop.visits",
        columns: ["orders", "returns", "members", "return_rate", "cost"].map(
          (metric) => ({ metric, dataset: "shop" }),
        ),
      },
    },
  ],
};
const KIND_ROWS = {
  ...rowsOf("visits", [{ "shop.visits": "One", orders: 4 }]),
  tags: {
    orders: ["unit:count", "rollup:sum"],
    returns: ["unit:count", "rollup:distinct"],
    members: ["unit:count", "rollup:last"],
    return_rate: ["unit:rate", "rollup:rate"],
    cost: ["unit:count", "rollup:sum"],
  },
  dataset: "shop",
  withheld: [
    {
      dataset: "shop",
      name: "cost",
      error: {
        status: 403,
        code: "masked_field_use",
        message: "Masked.",
        value: "supplier_terms",
      },
    },
  ],
} as unknown as Answer;

it("never shows 0 for a latest value, a rate or a count withheld from the reader", async () => {
  await openAt(
    "/pages/sales/overview",
    answers(page(STATEMENT, KINDS), { 1: KIND_ROWS }),
  );
  const [row] = cells();
  expect(row?.slice(0, 4)).toEqual(["4", "0", "–", "–"]);
  expect(row?.[4]).not.toMatch(/\d/u);
  expect(
    document.querySelector('tbody [data-masked-value="supplier_terms"]'),
  ).not.toBeNull();
});

it.each([
  ["failed", new ApiError(503, "unavailable", "No answer")],
  ["was refused", new ApiError(403, "forbidden", "You may not read this.")],
])("shows no number at all where the read %s", async (_, error) => {
  await openAt(
    "/pages/sales/overview",
    answers(page(STATEMENT, section("Visits")), { 1: error }),
  );
  expect(seen()).toEqual(["Visits"]);
  expect(cells()).toEqual([]);
  expect(sections()[1]?.textContent).not.toMatch(/\d/u);
  expect(closing()).toBeUndefined();
});

it("leaves a missing count without a value on a page without a statement", async () => {
  await openAt("/pages/sales/overview", gaps(page(section("Visits")), 0));
  expect(cells()[0]).toEqual(["4", "–", "–"]);
});

/** A section whose only block is a table drawn by a script: one that listens, and one written before it could. */
const drawnBy = (text: string): Section => ({
  title: "Passes",
  blocks: [{ table: { ...table("passes"), draw: "bars", code: { text } } }],
});
const LISTENS = drawnBy("mb.onData(draw);");
const DEAF = drawnBy("draw(Anfra.block);");

it("leaves out a drawn table without rows as it does a plain one", async () => {
  await openAt(
    "/pages/sales/overview",
    answers(page(STATEMENT, section("Visits"), LISTENS), {
      1: FULL("visits"),
      2: NONE("passes"),
    }),
  );
  expect(seen()).toEqual(["Visits"]);
  expect(closing()).toBe("Nothing in this period: Passes");
});

it("keeps a drawn table without rows whose script does not listen, as it has its own words for that", async () => {
  await openAt(
    "/pages/sales/overview",
    answers(page(STATEMENT, section("Visits"), DEAF), {
      1: FULL("visits"),
      2: NONE("passes"),
    }),
  );
  expect(seen()).toEqual(["Visits", "Passes"]);
  expect(document.querySelector("[data-drawn]")).not.toBeNull();
  expect(closing()).toBeUndefined();
});

it("hands a script that listens the 0 for a missing count, and any other its answer as it was read", async () => {
  await openAt("/pages/sales/overview", gaps(page(STATEMENT, LISTENS), 1));
  expect(drawn.rows[0]).toMatchObject({
    orders: 4,
    returns: 0,
    net_sales: null,
  });
  close();
  await openAt("/pages/sales/overview", gaps(page(STATEMENT, DEAF), 1));
  expect(drawn.rows[0]).toMatchObject({ orders: 4, returns: null });
});
