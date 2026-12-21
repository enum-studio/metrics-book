import { act, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { formatDifference } from "@metrics-book/charts";
import { gridValue, shortColumn } from "../../charts/compact-value";
import { useDialogs } from "../../shell/dialog-test";
import { pageQuery } from "../data";
import { pageFilters } from "../filters";
import { HintsDrawn } from "../hint";
import { RowsNumber } from "../../rows/number";
import { RowsContext, type RowsTarget } from "../../rows/open";
import { Presenting, PreviewIdentity } from "../preview-context";
import { PdfLayout, PrintMode } from "../print-mode";
import { close, openAt, PAGE, SHELL, TODAY } from "../test-open";
import { Figure } from "./figure";
import { pivotPartQuery } from "./pivot/data";
import { tableQuery } from "./table/data";

useDialogs();
afterEach(close);

// A block's inputs as the page answer carries them: JSON values.
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const BRAND = { locale: "en-US", currency: "EUR" };
const AED = "[$AED] #,##0";
const plain = (text: string | null) => text?.replaceAll("\u00a0", " ") ?? null;

it.each([
  [9_025_535, "AED 9.03M"],
  [21_476_167, "AED 21.5M"],
  [678_190, "AED 678K"],
  [63_034, "AED 63K"],
  [-12_868, "-AED 12.9K"],
  // One way of writing down a column, so 9,870 is not beside 12.3K.
  [9_870, "AED 9.87K"],
  [3_286, "AED 3.29K"],
  // No longer in full than short.
  [999, null],
  [0, null],
])("writes %d of a short column as %s", (value, expected) => {
  expect(plain(gridValue(value, AED, BRAND))).toBe(expected);
});

// German has no short form below a million and Japanese none below ten thousand:
// Intl then only rounds, and 678.000 reads as exact.
it.each([
  ["de-DE", 678_190, null],
  ["de-DE", 9_034_000, "9,03 Mio. AED"],
  ["ja-JP", 1_234, null],
  ["ja-JP", 678_190, "AED 67.8\u4e07"],
])("writes in %s %d as %s", (locale, value, expected) => {
  expect(plain(gridValue(value, AED, { ...BRAND, locale }))).toBe(expected);
});

it.each([
  ["an amount", ["unit:money", "rollup:sum"], true],
  ["a distinct count", ["unit:count", "rollup:distinct"], true],
  ["a price per visit", ["unit:money", "rollup:ratio"], false],
  ["an average", ["unit:money", "rollup:average"], false],
  ["a rate", ["unit:rate", "rollup:ratio"], false],
  ["a count of days", ["unit:duration", "rollup:sum"], false],
  ["a metric that does not say its kind", [], false],
])("shortens a column of %s: %s", (_, tags, expected) => {
  expect(shortColumn(tags, [null, "12000.5", 3])).toBe(expected);
  // Its largest number decides, and none here is large.
  expect(shortColumn(tags, [null, 9_999, -3])).toBe(false);
});

it("shortens a change without its sign, which its arrow says", () => {
  expect(
    gridValue(
      -17_000,
      "#,##0",
      { ...BRAND, signDisplay: "never" },
      formatDifference,
    ),
  ).toBe("17K");
});

it("says the full number and what a click does in one title", () => {
  const target: RowsTarget = {
    dataset: "shop",
    metric: "sales",
    label: "Sales",
    filters: [],
  };
  const page = renderToStaticMarkup(
    <HintsDrawn.Provider value={true}>
      <RowsContext.Provider value={() => undefined}>
        <RowsNumber target={target}>
          <Figure full="9,025,535" short="9.03M" />
        </RowsNumber>
      </RowsContext.Provider>
    </HintsDrawn.Provider>,
  );
  expect(page).toContain('<span title="9,025,535. See the rows">');
});

it("draws the short number on the page and the full one in every file and in Present", () => {
  const figure = <Figure full="9,025,535" short="9.03M" />;
  const page = renderToStaticMarkup(figure);
  expect(page).toContain('title="9,025,535"');
  expect(page).toContain('<span aria-hidden="true">9.03M</span>');
  const files: ReactNode[] = [
    <PreviewIdentity value="person">{figure}</PreviewIdentity>,
    <Presenting value={true}>{figure}</Presenting>,
    <PdfLayout value={true}>{figure}</PdfLayout>,
    <PrintMode value={{ empty: new Set(), report: () => undefined }}>
      {figure}
    </PrintMode>,
  ];
  for (const file of files)
    expect(renderToStaticMarkup(file)).toBe("9,025,535");
});

it("shortens a table's cells, change and total, orders by the whole number and shows it large", async () => {
  const table: { [key: string]: Json } = {
    rows: "shop.name",
    columns: [
      { metric: "sales", dataset: "shop", bar: true, change: "number" },
      { metric: "price", dataset: "shop" },
    ],
    sort: "sales",
    totals: true,
  };
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ table }] }],
    });
    client.setQueryData(
      tableQuery(table, filters, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          ["Amber", 9_031_000, -17_000],
          ["Birch", 9_034_000, 1_200],
          ["Cedar", 141, null],
          ["Dune", null, null],
        ].map(([name, sales, change]) => ({
          "shop.name": name,
          sales,
          "change:sales": change,
          price: 12_000,
        })),
        key: "shop.name",
        types: {},
        data: { columns: [], rows: [] },
        formats: { sales: "#,##0", price: "#,##0" },
        short: ["sales", "change:sales"],
        csv: "/api/v1/query-results/result.csv",
        capped: false,
        // The warehouse writes a decimal total as text.
        totals: {
          sales: "18065141.40",
          "change:sales": -15_800,
          price: 12_000,
        },
      },
    );
  });
  const rows = (within: ParentNode, part: string) =>
    [...within.querySelectorAll("tbody tr")].map((row) => {
      const copy = row.cloneNode(true) as Element;
      for (const hidden of copy.querySelectorAll(part)) hidden.remove();
      return [...copy.querySelectorAll("th, td")].map((cell) =>
        cell.textContent.toLowerCase().replace(/ (?:up|down)$/u, ""),
      );
    });
  // Two numbers that read the same still stand in their own order.
  expect(rows(document, ".sr-only")).toEqual([
    ["birch", "9.03m", "\u2191 1.2k", "12,000"],
    ["amber", "9.03m", "\u2193 17k", "12,000"],
    ["cedar", "141", "-", "12,000"],
    ["dune", "no value", "-", "12,000"],
    ["total", "18.1m", "\u2193 15.8k", "12,000"],
  ]);
  const whole = [
    ["birch", "9,034,000", "\u2191 1,200", "12,000"],
    ["amber", "9,031,000", "\u2193 17,000", "12,000"],
    ["cedar", "141", "-", "12,000"],
    ["dune", "no value", "-", "12,000"],
    ["total", "18,065,141", "\u2193 15,800", "12,000"],
  ];
  // What a screen reader says: the arrow and the short number are hidden from it.
  expect(rows(document, "[aria-hidden=true]")).toEqual(
    whole.map((row) =>
      row.map((text) => text.replace(/^(?:[\u2191\u2193] |-$)/u, "")),
    ),
  );
  // Without a mouse: View large is a button of its own, by keyboard or tap.
  const opener = document.querySelector<HTMLElement>("[data-large-view]");
  act(() => {
    opener?.focus();
  });
  expect(document.activeElement).toBe(opener);
  act(() => {
    opener?.click();
  });
  const large = document.querySelector("dialog[data-side-sheet]");
  if (large === null) throw new Error("no large view");
  expect(rows(large, ".sr-only")).toEqual(whole);
});

it("shortens a pivot's money, its totals with it", async () => {
  const pivot: { [key: string]: Json } = {
    rows: "shop.region",
    columns: "shop.channel",
    metrics: [{ metric: "sales", dataset: "shop" }],
    totals: true,
  };
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  const answers = {
    cells: [
      { r: "North", c: "Web", v: 1_234_567 },
      { r: "North", c: "Store", v: "9870.5" },
      { r: "South", c: "Web", v: 141 },
    ],
    rows: [
      { r: "North", c: "", v: 1_244_437.5 },
      { r: "South", c: "", v: 141 },
    ],
    columns: [
      { r: "", c: "Web", v: 1_234_708 },
      { r: "", c: "Store", v: "9870.5" },
    ],
    grand: [{ r: "", c: "", v: 1_244_578.5 }],
  };
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ pivot }] }],
    });
    for (const [part, cells] of Object.entries(answers))
      client.setQueryData(
        pivotPartQuery(
          pivot,
          0,
          part as keyof typeof answers,
          filters,
          null,
          "person:viewer",
        ).queryKey,
        {
          cells,
          partial: false,
          capped: false,
          truncated: false,
          // The cells decide, and the totals follow them.
          short: part === "cells",
          limit: 5000,
          date: null,
          format: "#,##0",
          csv: "/api/v1/query-results/result.csv",
        },
      );
  });
  const seen = (hidden: string) =>
    [
      ...document.querySelectorAll("[data-block=pivot] :is(tbody, tfoot) tr"),
    ].map((row) => {
      const copy = row.cloneNode(true) as Element;
      for (const each of copy.querySelectorAll(hidden)) each.remove();
      return [...copy.querySelectorAll("td")].map((cell) =>
        cell.textContent.toLowerCase(),
      );
    });
  expect(seen(".sr-only")).toEqual([
    ["9.87k", "1.23m", "1.24m"],
    [expect.any(String), "141", "141"],
    ["9.87k", "1.23m", "1.24m"],
  ]);
  expect(seen("[aria-hidden=true]")[2]).toEqual([
    "9,871",
    "1,234,708",
    "1,244,579",
  ]);
});
