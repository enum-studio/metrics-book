import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useDialogs } from "../../shell/dialog-test";
import { pageQuery, type Page } from "../data";
import { pageFilters } from "../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../test-open";
import { trendQuery } from "./data";
import { pivotPartQuery } from "./pivot/data";
import { tableQuery } from "./table/data";

vi.mock("../../charts/line", () => ({
  LineView: ({ scope }: { scope?: unknown }) => (
    <div data-line data-scoped={scope === undefined ? "no" : "yes"} />
  ),
}));

useDialogs();
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

const SALES = { metric: "net_sales", dataset: "shop" };
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
// A block's inputs as the page answer carries them: JSON values.
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const TABLE: { [key: string]: Json } = {
  rows: "shop.name",
  columns: [
    { dimension: "shop.about" },
    { metric: "orders", dataset: "shop" },
    { metric: "sales", dataset: "shop" },
  ],
  sort: "sales",
};
const TREND = { metrics: [SALES], grain: "week", annotations: false };

const show = (
  blocks: Page["sections"][number]["blocks"],
  {
    search = "",
    phone = false,
    masked = undefined as readonly string[] | undefined,
  } = {},
) => {
  // After test-open's own stub, which no viewport matches.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && query.includes("width < 640px"),
  }));
  return openAt(`/pages/sales/overview${search}`, (client: QueryClient) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ title: "Shops", blocks }],
    });
    client.setQueryData(
      trendQuery(SALES, FILTERS, null, "week", true).queryKey,
      {
        data: {
          current: { points: [], columns: [], rows: [] },
          previous: null,
        },
        label: "Net sales",
        format: null,
        direction: "higher",
        current: [{ date: "2026-11-02", value: 1200 }],
        previous: [{ date: "2026-10-05", value: 1000 }],
      },
    );
    client.setQueryData(
      tableQuery(TABLE, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: ["Amber", "Birch"].map((name, index) => ({
          "shop.name": name,
          "shop.about": "Outerwear and knitwear for cold coasts and winters.",
          orders: 10 + index,
          sales: 200 - index,
        })),
        key: "shop.name",
        types: {},
        data: { columns: [], rows: [] },
        formats: {},
        csv: "/api/v1/query-results/result.csv",
        capped: false,
        ...(masked !== undefined && { masked }),
      },
    );
  });
};
const need = (selector: string, within: ParentNode = document) => {
  const found = within.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
};
const LARGE = "dialog[data-side-sheet]";
const dialog = () => document.querySelector(LARGE);
const press = (element: HTMLElement) => {
  act(() => {
    element.focus();
    element.click();
  });
};
const opener = () => need("[data-block] [data-large-view]");
const shown = (within: ParentNode) =>
  [...within.querySelectorAll("thead th:not([data-away])")].map(
    (cell) => cell.textContent,
  );

it("shows the trend large from the numbers already read, switches there, and closes back to its button", async () => {
  const { client, router } = await show([{ trend: TREND }]);
  const asked: string[] = [];
  const stop = client.getQueryCache().subscribe((event) => {
    // A new query, a new reader of one or a fetch would each ask the api. A
    // reader with fetching off never does: the reach mark only looks at the
    // page's read (useUnapplied).
    if (
      event.type === "added" ||
      (event.type === "observerAdded" &&
        event.observer.options.enabled !== false) ||
      (event.type === "updated" && event.action.type === "fetch")
    )
      asked.push(`${event.type} ${JSON.stringify(event.query.queryKey)}`);
  });
  expect(dialog()).toBeNull();
  press(opener());
  expect(dialog()?.getAttribute("aria-label")).toBe("Net sales");
  // The chart behind the dialog follows no pointer in front of it.
  expect(
    [...document.querySelectorAll("[data-line]")].map((line) =>
      line.getAttribute("data-scoped"),
    ),
  ).toEqual(["yes", "no"]);
  press(need(`${LARGE} button[aria-label=Table]`));
  expect(router.state.location.search).toEqual({ "trend.0.0.view": "table" });
  expect(shown(need(LARGE))).toEqual([
    "Date",
    "Net sales",
    "Previous period",
    "Change",
  ]);
  expect(asked).toEqual([]);
  stop();

  const focus = vi.spyOn(opener(), "focus");
  act(() => {
    need(LARGE).dispatchEvent(new Event("cancel", { cancelable: true }));
  });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener());
  // Focus comes back without moving the page.
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });

  press(opener());
  press(need(`${LARGE} button[aria-label=Close]`));
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener());
});

it("keeps the pivot's large view open while another metric reads", async () => {
  const inputs = {
    rows: "shop.name",
    columns: "dates.month",
    metrics: [SALES, { metric: "orders", dataset: "shop" }],
  };
  const { client } = await show([{ pivot: inputs }]);
  const answer = (index: number, value: number) =>
    act(async () => {
      client.setQueryData(
        pivotPartQuery(inputs, index, "cells", FILTERS, null, "person:viewer")
          .queryKey,
        {
          cells: [{ r: "Amber", c: "2026-11", v: value }],
          partial: false,
          capped: false,
          truncated: false,
          short: false,
          date: null,
          limit: 5000,
          format: null,
          csv: "/api/v1/query-results/pivot.csv",
        },
      );
      // The cache tells its readers on the next turn.
      await new Promise((done) => setTimeout(done, 0));
    });
  await answer(0, 1200);
  press(opener());
  const before = need(LARGE);
  press(need(`${LARGE} [role=tab][aria-selected=false]`));
  expect(need(LARGE)).toBe(before);
  expect(before.querySelector("table")).toBeNull();
  await answer(1, 77);
  expect(need(LARGE)).toBe(before);
  expect(need("table", before).textContent).toContain("77");
  press(need("button[aria-label=Close]", before));
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener());
});

it("offers no large view until there is something to show", async () => {
  await show([{ trend: { ...TREND, grain: "day" } }]);
  expect(opener().getAttribute("aria-disabled")).toBe("true");
  press(opener());
  expect(dialog()).toBeNull();
});

it("keeps a narrow desktop block a table, gives up its last columns and shows them all large", async () => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(320);
  vi.spyOn(
    HTMLTableCellElement.prototype,
    "getBoundingClientRect",
  ).mockReturnValue(new DOMRect(0, 0, 100, 20));
  await show([{ table: TABLE }, { trend: TREND }], {
    search: "?trend.0.1.view=table",
  });
  const table = need("[data-block=table]");
  expect(table.querySelector(".data-matrix")).not.toBeNull();
  expect(table.querySelector(".data-table")).toBeNull();
  // The sorted column is the last one, and goes after the others.
  expect(shown(table)).toEqual(["Name", "About", "Sales"]);
  expect(
    table.querySelectorAll("tbody tr:first-child > [data-away]"),
  ).toHaveLength(1);
  expect(table.textContent).toContain("2 rows · 3 of 4 columns");
  // A trend gives up the earlier number, whose change stays.
  expect(shown(need("[data-block=trend]"))).toEqual([
    "Date",
    "Net sales",
    "Change",
  ]);
  press(opener());
  expect(dialog()?.getAttribute("aria-label")).toBe("Shops");
  expect(shown(need(LARGE))).toEqual(["Name", "About", "Orders", "Sales"]);
  expect(dialog()?.textContent).not.toContain("of 4 columns");
});

it("names a masked column that has no room", async () => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(320);
  vi.spyOn(
    HTMLTableCellElement.prototype,
    "getBoundingClientRect",
  ).mockReturnValue(new DOMRect(0, 0, 100, 20));
  // The column before the sorted one is the first to go.
  await show([{ table: TABLE }], { masked: ["orders"] });
  const table = need("[data-block=table]");
  expect(table.textContent).toContain("3 of 4 columns · masked: Orders");
  expect(
    need("[data-mb-sealed]", table.querySelector("p") ?? table).textContent,
  ).toBe(" · masked: Orders");
});

it("draws a card per row on a phone, every value in it, and the table in its large view", async () => {
  await show([{ table: TABLE }], { phone: true });
  const block = need("[data-block=table]");
  expect(block.querySelector(".data-matrix")).toBeNull();
  expect(
    [...need("tr.data-row", block).querySelectorAll("[data-label]")].map(
      (cell) => cell.getAttribute("data-label"),
    ),
  ).toEqual(["About", "Orders", "Sales"]);
  expect(block.querySelector("[data-away]")).toBeNull();
  expect(block.querySelector("[aria-label='Sort rows']")).not.toBeNull();
  press(opener());
  expect(need(LARGE).querySelector(".data-matrix")).not.toBeNull();
  expect(need(LARGE).querySelector("[aria-label='Sort rows']")).toBeNull();
});
