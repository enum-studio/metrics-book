import type { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { pageQuery, type Page } from "./data";
import { pageFilters, type FilterSearch } from "./filters";
import {
  cssString,
  issuedOn,
  periodText,
  printsAsDocument,
} from "./print-mode";
import { tableQuery, type TableAnswer } from "./blocks/table/data";
import { record } from "./blocks/records/fixtures";
import { recordsQuery } from "./blocks/records/data";
import { close, openAt, PAGE, SHELL, TODAY } from "./test-open";

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const DAYS = {
  rows: "shop.day",
  page_size: 10,
  columns: [
    { metric: "visits", dataset: "shop", label: "Visits" },
    { metric: "refunds", dataset: "shop", label: "Refunds" },
    { metric: "gifts", dataset: "shop", label: "Gifts" },
    { metric: "credits", dataset: "shop", label: "Credits" },
  ],
};
const EMPTY = { rows: "shop.gap", columns: [{ metric: "visits" }] };
// Sixty days of rows arrive in no order: a printed table reads first to last.
const DAY_ROWS = ["03", "01", "02"].map((day, at) => ({
  "shop.day": `2026-11-${day}`,
  visits: at === 0 ? 0 : 10 + at,
  refunds: null,
  gifts: "",
  // Only a real zero and nothing: the column stays.
  credits: at === 0 ? 0 : null,
}));
/** One block's settings, as a page carries them. */
type Block = Page["sections"][number]["blocks"][number][string];
const page = (...sections: Page["sections"]): Page => ({
  ...PAGE,
  exports: ["pdf"],
  sections,
});
const result = (rows: Record<string, unknown>[], key: string) => ({
  rows,
  key,
  types: {},
  data: { columns: [], rows: [] },
  formats: {},
  csv: "/api/v1/query-results/result.csv",
  capped: false,
});
const seed = (document: Page, footer?: string) => (client: QueryClient) => {
  client.setQueryData(pageQuery(PAGE.path).queryKey, document);
  client.setQueryData(
    tableQuery(DAYS, FILTERS, null, undefined, "person:viewer").queryKey,
    result(DAY_ROWS, "shop.day"),
  );
  client.setQueryData(
    tableQuery(EMPTY, FILTERS, null, undefined, "person:viewer").queryKey,
    result([], "shop.gap"),
  );
  if (footer !== undefined)
    client.setQueryData(
      brandQuery.queryKey,
      parseBrand({
        name: "Acme",
        statement_footer: footer,
        own_logo: false,
        paths: {},
        ...DEFAULT_NUMBER_BRAND,
        ...DEFAULT_LOOK,
      }),
    );
};
const seedLogo =
  (document: Page, own: { light: boolean; dark: boolean }) =>
  (client: QueryClient) => {
    seed(document)(client);
    client.setQueryData(
      brandQuery.queryKey,
      parseBrand({
        name: "Acme",
        own_logo: own.light || own.dark,
        own_logo_light: own.light,
        own_logo_dark: own.dark,
        // paths.logo names the core's logo when the project drew no light one.
        paths: { logo: "/brand/logo.svg", logo_dark: "/brand/logo-dark.svg" },
        ...DEFAULT_NUMBER_BRAND,
        ...DEFAULT_LOOK,
      }),
    );
  };
const STATEMENT = { statement: { size: "a4" } };
const text = () => document.querySelector("main")?.textContent ?? "";
afterEach(close);

it("prints an exported statement page as a document: a table in order, with no controls", async () => {
  await openAt(
    "/pages/sales/overview?export=pdf",
    seed(
      page(
        { blocks: [STATEMENT] },
        { title: "Days", blocks: [{ table: DAYS }] },
      ),
    ),
  );
  expect(document.querySelector("[data-print]")).not.toBeNull();
  const heads = [...document.querySelectorAll(".print-table th")].map(
    (each) => each.textContent,
  );
  // The governed names read as the page's own words; the column with no value is left out.
  expect(heads).toEqual(["Day", "Visits", "Credits"]);
  const days = [...document.querySelectorAll(".print-table tbody tr")].map(
    (row) => row.firstElementChild?.textContent,
  );
  expect(days).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
  // A real zero is a value and stays.
  expect(
    document.querySelector(".print-table tbody tr:last-child")?.textContent,
  ).toContain("0");
  expect(text()).not.toMatch(/Sort by|rows\b|Search rows/);
  expect(document.querySelector("[data-download]")).toBeNull();
  expect(document.querySelector("[data-statement-issued]")?.textContent).toBe(
    "Issued 24 November 2026 (UTC)",
  );
});

it("prints a table's total as its last row, under the columns that print", async () => {
  const totalled = { ...DAYS, totals: true };
  const document_ = page({ blocks: [STATEMENT, { table: totalled }] });
  await openAt("/pages/sales/overview?export=pdf", (client) => {
    seed(document_)(client);
    client.setQueryData(
      tableQuery(totalled, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        ...result(DAY_ROWS, "shop.day"),
        totals: { visits: 23, refunds: null, gifts: null, credits: 0 },
      },
    );
  });
  const last = document.querySelector(".print-table tbody tr:last-child");
  expect(last?.hasAttribute("data-table-total")).toBe(true);
  expect([...(last?.children ?? [])].map((each) => each.textContent)).toEqual([
    "Total",
    "23",
    "0",
  ]);
});

it("prints a withheld column marked, and a table of nothing else", async () => {
  const held = { ...DAYS, columns: [{ metric: "cost", dataset: "shop" }] };
  const title = "Hidden: you can't unmask supplier_terms";
  await openAt("/pages/sales/overview?export=pdf", (client) => {
    seed(page({ blocks: [STATEMENT, { table: held }] }))(client);
    client.setQueryData(
      tableQuery(held, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        ...result(DAY_ROWS, "shop.day"),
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
      },
    );
  });
  expect(
    [...document.querySelectorAll(".print-table th")].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Day", "Cost"]);
  expect(
    document.querySelectorAll(`.print-table [title="${title}"]`),
  ).toHaveLength(3);
});

it("prints why a table has no total of its rows", async () => {
  const totalled = { ...DAYS, totals: "rows" };
  const missing = "No total of these rows: their key is a date.";
  await openAt("/pages/sales/overview?export=pdf", (client) => {
    seed(page({ blocks: [STATEMENT, { table: totalled }] }))(client);
    client.setQueryData(
      tableQuery(totalled, FILTERS, null, undefined, "person:viewer").queryKey,
      { ...result(DAY_ROWS, "shop.day"), totalsMissing: missing },
    );
  });
  expect(document.querySelectorAll(".print-table tbody tr")).toHaveLength(3);
  expect(text()).toContain(missing);
});

it("leaves out a printed section whose blocks read nothing, and keeps one that reads a value", async () => {
  await openAt(
    "/pages/sales/overview?export=pdf",
    seed(
      page(
        { blocks: [STATEMENT] },
        { title: "Days", blocks: [{ table: DAYS }] },
        { title: "Gaps", blocks: [{ table: EMPTY }] },
      ),
    ),
  );
  const sections = [...document.querySelectorAll(".block-stack > section")];
  expect(sections.map((each) => each.hasAttribute("hidden"))).toEqual([
    false,
    false,
    true,
  ]);
  expect(sections[2]?.hasAttribute("data-section-empty")).toBe(true);
  // Paper names no section it leaves out.
  expect(document.querySelector("[data-sections-empty]")).toBeNull();
});

const VENUES = {
  rows: "shop.venue",
  columns: [
    { metric: "child_places", dataset: "shop", hide_when_all_zero: true },
  ],
};
const ZEROS = ["Harbour", "Lakeside", "Station"].map((venue) => ({
  "shop.venue": venue,
  child_places: 0,
}));
/** A statement's PDF with one table in a section named Venues. */
const printVenues = async (
  table: Readonly<Record<string, unknown>>,
  answer: TableAnswer,
  { search = {} }: { search?: FilterSearch } = {},
) => {
  const query = Object.entries(search).map(
    ([name, value]) => `&${name}=${String(value)}`,
  );
  await openAt(
    `/pages/sales/overview?export=pdf${query.join("")}`,
    (client) => {
      seed(
        page(
          { blocks: [STATEMENT] },
          { title: "Venues", blocks: [{ table: table as Block }] },
        ),
      )(client);
      client.setQueryData(
        tableQuery(
          table,
          pageFilters(SHELL.filters, search, {
            today: TODAY,
            weekStarts: "monday",
          }),
          null,
          undefined,
          "person:viewer",
        ).queryKey,
        answer,
      );
    },
  );
  const section = [...document.querySelectorAll(".block-stack > section")][1];
  if (section === undefined) throw new Error("no section");
  return section;
};

it.each<[string, Readonly<Record<string, unknown>>, { search?: FilterSearch }]>(
  [
    ["the page's dates", VENUES, {}],
    ["all dates", { ...VENUES, period: false }, {}],
    ["a filter", VENUES, { search: { country: "DK" } }],
    [
      "a split",
      {
        ...VENUES,
        splits: [
          { rows: "shop.day", button: "Day" },
          { rows: "shop.venue", button: "Venue" },
        ],
      },
      {},
    ],
  ],
)(
  "leaves out a table with nothing to print for %s, and never says that it has no rows",
  async (_, table, options) => {
    // Three venues whose only column is left out, and then no venue at all.
    for (const rows of [ZEROS, []]) {
      const section = await printVenues(
        table,
        result(rows, "shop.venue"),
        options,
      );
      expect(section.hasAttribute("hidden")).toBe(true);
      expect(text()).not.toMatch(/No data|Nothing (?:in|to)/u);
      close();
    }
  },
);

it("prints a table with a withheld column and no rows, with its message under the heading", async () => {
  const section = await printVenues(VENUES, {
    ...result([], "shop.venue"),
    dataset: "shop",
    withheld: [
      {
        dataset: "shop",
        name: "child_places",
        error: { status: 403, code: "masked_field_use", message: "Masked." },
      },
    ],
  });
  expect(section.hasAttribute("hidden")).toBe(false);
  expect(section.textContent).toContain("Nothing in this period");
});

it("prints ordinary PDFs without controls, keeping the table's order, page size and links", async () => {
  const paged = { ...DAYS, page_size: 2, link: "example/[day]" };
  const document_ = page({ title: "Days", blocks: [{ table: paged }] });
  const seedPaged = (client: QueryClient) => {
    seed(document_)(client);
    client.setQueryData(
      tableQuery(paged, FILTERS, null, undefined, "person:viewer").queryKey,
      result(DAY_ROWS, "shop.day"),
    );
  };
  await openAt("/pages/sales/overview?export=pdf", seedPaged);
  expect(document.querySelector("[data-pdf]")).not.toBeNull();
  expect(document.querySelector("[data-print]")).toBeNull();
  expect(
    [...document.querySelectorAll(".print-table th")].map(
      (cell) => cell.textContent,
    ),
  ).toEqual(["Day", "Visits", "Refunds", "Gifts", "Credits"]);
  expect(
    [...document.querySelectorAll(".print-table tbody tr")].map(
      (row) => row.firstElementChild?.textContent,
    ),
  ).toEqual(["2026-11-02", "2026-11-01"]);
  expect(
    document.querySelector(".print-table tbody a")?.getAttribute("href"),
  ).toContain("/pages/example/2026-11-02");
  expect(
    document.querySelector("div:has(> .print-table) + p")?.textContent,
  ).toBe("Rows 1–2 of 3");
  expect(text()).not.toMatch(/Search rows|All \(3\)/);
  expect(document.querySelector("[data-download]")).toBeNull();
  expect(document.querySelector(".print-table thead button")).toBeNull();
  close();
  await openAt("/pages/sales/overview?export=pdf&table.0.0.page=1", seedPaged);
  expect(document.querySelectorAll(".print-table tbody tr")).toHaveLength(1);
  expect(
    document.querySelector("div:has(> .print-table) + p")?.textContent,
  ).toBe("Rows 3–3 of 3");
  close();
  await openAt(
    "/pages/sales/overview",
    seed(
      page(
        { blocks: [STATEMENT] },
        { title: "Days", blocks: [{ table: DAYS }] },
      ),
    ),
  );
  expect(document.querySelector("[data-pdf]")).toBeNull();
  expect(document.querySelector("[data-print]")).toBeNull();
  expect(document.querySelector("[data-download]")).not.toBeNull();
});

it("keeps the row count when an ordinary PDF table fits on one page", async () => {
  await openAt(
    "/pages/sales/overview?export=pdf",
    seed(page({ title: "Days", blocks: [{ table: DAYS }] })),
  );
  expect(document.querySelectorAll(".print-table tbody tr")).toHaveLength(3);
  expect(
    document.querySelector("div:has(> .print-table) + p")?.textContent,
  ).toBe("3 rows");
});

it("puts the brand's footer in the page margin, written as one CSS string", async () => {
  await openAt(
    "/pages/sales/overview?export=pdf",
    seed(
      page({ blocks: [STATEMENT] }, { blocks: [{ table: DAYS }] }),
      'Confidential "draft" \\ for the partner only.',
    ),
  );
  // Set through the style object: an inline style element is refused by the page's policy.
  expect(
    document.documentElement.style.getPropertyValue("--mb-statement-footer"),
  ).toBe('"Confidential \\"draft\\" \\\\ for the partner only."');
});

it("knows which pages print as documents", () => {
  const withStatement = page({ blocks: [STATEMENT] });
  expect(printsAsDocument(withStatement, "pdf")).toBe(true);
  expect(printsAsDocument(withStatement, "pptx")).toBe(false);
  expect(printsAsDocument(withStatement)).toBe(false);
  expect(printsAsDocument(page({ blocks: [{ table: DAYS }] }), "pdf")).toBe(
    false,
  );
  expect(
    printsAsDocument(
      page({ blocks: [{ statement: { exports: ["markdown"] } }] }),
      "pdf",
    ),
  ).toBe(false);
});

it("writes the issue date in the project's locale and says the zone", () => {
  const late = new Date("2026-12-09T23:30:00-05:00");
  expect(issuedOn(late, "en-GB")).toEqual({
    date: "10 December 2026",
    zone: "UTC",
  });
  expect(issuedOn(late, "da-DK").date).toBe("10. december 2026");
});

it("escapes a footer so it cannot end its string", () => {
  expect(cssString('a"b\\c\nd')).toBe('"a\\"b\\\\c d"');
  expect(cssString("a\fb\u2028c")).toBe('"a b c"');
});

it("prints a record column for every row, not only the first page of the screen", async () => {
  const NOTES: Block = {
    rows: "shop.day",
    page_size: 1,
    columns: [
      { metric: "visits", dataset: "shop" },
      { record: "note", show: "latest" },
    ],
  };
  await openAt("/pages/sales/overview?export=pdf", (client) => {
    seed(
      page(
        { blocks: [STATEMENT] },
        { title: "Notes", blocks: [{ table: NOTES }] },
      ),
    )(client);
    client.setQueryData(
      tableQuery(NOTES, FILTERS, null, undefined, "person:viewer").queryKey,
      result(DAY_ROWS, "shop.day"),
    );
    // Every row's key is asked for at once: the screen's first page would ask for one.
    client.setQueryData(
      recordsQuery(
        "note",
        ["2026-11-03", "2026-11-01", "2026-11-02"],
        "person:viewer",
      ).queryKey,
      {
        records: [
          { ...record("a", TODAY, "Third day note"), key: "2026-11-03" },
          { ...record("b", TODAY, "First day note"), key: "2026-11-01" },
          { ...record("c", TODAY, "Second day note"), key: "2026-11-02" },
        ],
      },
    );
  });
  const cells = [...document.querySelectorAll(".print-table tbody tr")].map(
    (row) => row.textContent,
  );
  expect(cells).toHaveLength(3);
  expect(cells[0]).toContain("First day note");
  expect(cells[1]).toContain("Second day note");
  expect(cells[2]).toContain("Third day note");
});

it("prints the project's own light logo in the masthead, else its name", async () => {
  await openAt(
    "/pages/sales/overview?export=pdf",
    seedLogo(page({ blocks: [STATEMENT] }), { light: true, dark: false }),
  );
  expect(
    document.querySelector("[data-print-logo] img")?.getAttribute("src"),
  ).toBe("/brand/logo.svg");
});

it("prints the name, never the core's logo, when the project drew only a dark logo", async () => {
  await openAt(
    "/pages/sales/overview?export=pdf",
    seedLogo(page({ blocks: [STATEMENT] }), { light: false, dark: true }),
  );
  expect(document.querySelector("[data-print-logo] img")).toBeNull();
  expect(
    document.querySelector("[data-print-logo] .print-brand-name")?.textContent,
  ).toBe("Acme");
});

it("writes a period the way a reader says it, in the project's locale", () => {
  expect(periodText("2026-11-01", "2026-11-30", "en-GB")).toBe(
    "1\u2009–\u200930 November 2026",
  );
  expect(periodText("2026-10-01", "2026-11-30", "en-GB")).toBe(
    "1 October\u2009–\u200930 November 2026",
  );
  expect(periodText("2026-11-05", "2026-11-05", "en-GB")).toBe(
    "5 November 2026",
  );
  // Not a date: shown as it came, never as "Invalid Date".
  expect(periodText("soon", "later", "en-GB")).toBe("soon to later");
});

it("leaves out a column asked to hide when every row is zero, and only that column", async () => {
  const hiding: Block = {
    ...DAYS,
    columns: [
      { metric: "visits", dataset: "shop", hide_when_all_zero: true },
      { metric: "credits", dataset: "shop", hide_when_all_zero: true },
      { metric: "refunds", dataset: "shop" },
    ],
  };
  const zeros = DAY_ROWS.map((row) => ({
    ...row,
    refunds: 0,
    credits: row.credits === null ? "0.00" : row.credits,
  }));
  await openAt("/pages/sales/overview?export=pdf", (client) => {
    seed(
      page(
        { blocks: [STATEMENT] },
        { title: "Days", blocks: [{ table: hiding }] },
      ),
    )(client);
    client.setQueryData(
      tableQuery(hiding, FILTERS, null, undefined, "person:viewer").queryKey,
      result(zeros, "shop.day"),
    );
  });
  const heads = [...document.querySelectorAll(".print-table th")].map(
    (each) => each.textContent,
  );
  // Credits is zero on every row (0 and "0.00") and asked to hide; visits has a value;
  // refunds is all zero too but did not ask, so a real zero stays.
  expect(heads).toEqual(["Day", "Visits", "Refunds"]);
});
