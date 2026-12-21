import { act, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { formatDifference } from "@metrics-book/charts";
import { gridValue } from "../../charts/compact-value";
import { useDialogs } from "../../shell/dialog-test";
import { pageQuery } from "../data";
import { pageFilters } from "../filters";
import { PreviewIdentity } from "../preview-context";
import { PdfLayout, PrintMode } from "../print-mode";
import { close, openAt, PAGE, SHELL, TODAY } from "../test-open";
import { Figure } from "./figure";
import { tableQuery } from "./table/data";

useDialogs();
afterEach(close);

const BRAND = { locale: "en-US", currency: "EUR" };
const AED = "[$AED] #,##0";
const plain = (text: string | null) => text?.replaceAll("\u00a0", " ") ?? null;

it.each([
  [9_025_535, "AED 9.03M"],
  [21_476_167, "AED 21.5M"],
  [678_190, "AED 678K"],
  [63_034, "AED 63K"],
  [-12_868, "-AED 12.9K"],
  [999_960, "AED 1M"],
  // Below 10,000 the number stands in full.
  [9_999, null],
  [3_286, null],
  [0, null],
])("writes %d of a grid as %s", (value, expected) => {
  expect(plain(gridValue(value, AED, BRAND))).toBe(expected);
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

it("draws the short number on the page and the full one in every file", () => {
  const figure = <Figure full="9,025,535" short="9.03M" />;
  const page = renderToStaticMarkup(figure);
  expect(page).toContain('title="9,025,535"');
  expect(page).toContain('<span aria-hidden="true">9.03M</span>');
  const files: ReactNode[] = [
    <PreviewIdentity value="person">{figure}</PreviewIdentity>,
    <PdfLayout value={true}>{figure}</PdfLayout>,
    <PrintMode value={{ empty: new Set(), report: () => undefined }}>
      {figure}
    </PrintMode>,
  ];
  for (const file of files)
    expect(renderToStaticMarkup(file)).toBe("9,025,535");
});

it("shortens a table's cells, change and total, and shows them in full large", async () => {
  const table = {
    rows: "shop.name",
    columns: [
      { metric: "sales", dataset: "shop", bar: true, change: "number" },
    ],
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
          { "shop.name": "Amber", sales: 9_025_535, "change:sales": -17_000 },
        ],
        key: "shop.name",
        types: {},
        data: { columns: [], rows: [] },
        formats: { sales: "#,##0" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
        // The warehouse writes a decimal total as text.
        totals: { sales: "9025535.40", "change:sales": -17_000 },
      },
    );
  });
  const seen = (within: ParentNode) =>
    [...within.querySelectorAll("tbody span[title] > [aria-hidden]")].map(
      (each) => each.textContent.toLowerCase(),
    );
  expect(seen(document)).toEqual(["9.03m", "17k", "9.03m", "17k"]);
  const bar = document.querySelector("[data-bar]");
  expect(bar?.getAttribute("aria-label")).toContain("9,025,535");
  act(() => {
    document.querySelector<HTMLElement>("[data-large-view]")?.click();
  });
  const large = document.querySelector("dialog[data-side-sheet]");
  if (large === null) throw new Error("no large view");
  expect(seen(large)).toEqual([]);
  expect(large.textContent).toContain("9,025,535");
  expect(large.textContent).toContain("17,000");
});
