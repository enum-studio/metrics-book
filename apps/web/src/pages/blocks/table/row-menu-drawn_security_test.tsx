/**
 * A drawn table's menu: the drawing names a row by its key, and the page finds
 * that row among those it gave the drawing and writes every item itself.
 */
import { act, useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery } from "../../data";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import type { DrawnMenus } from "../drawn-marks";
import { tableQuery } from "./data";

type Drawing = DrawnMenus & { onListening: (listens: boolean) => void };
const drawn = vi.hoisted(() => ({ given: [] as unknown[] }));
vi.mock("../drawn-marks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../drawn-marks")>()),
  DrawnMarks(props: Drawing) {
    drawn.given.push(props);
    const { onListening } = props;
    useEffect(() => {
      onListening(true);
    }, [onListening]);
    return <div data-drawn />;
  },
}));

const INPUTS = {
  rows: "partners.country",
  columns: [{ metric: "sales", dataset: "shop" }],
  draw: "bars",
  code: { text: "mb.onData(draw);" },
};

afterEach(() => {
  close();
  drawn.given.length = 0;
});

const show = async (answer = {}, inputs = {}) => {
  const table = { ...INPUTS, ...inputs };
  const opened = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ table }] }],
    });
    client.setQueryData(
      // A drawn block's inputs name the block (content.tsx), and they key the read.
      tableQuery(
        { ...table, block: "table" },
        pageFilters(
          SHELL.filters,
          {},
          { today: TODAY, weekStarts: "monday", shown: PAGE.filters },
        ),
        null,
        undefined,
        "person:viewer",
      ).queryKey,
      {
        rows: [
          { "partners.country": "DK", sales: 30 },
          { "partners.country": "SE", sales: 20 },
        ],
        key: "partners.country",
        types: {},
        data: { columns: [], rows: [] },
        formats: {},
        csv: "/api/v1/query-results/result.csv",
        capped: false,
        behind: {
          dataset: "shop",
          dates: { shop: "orders.ordered_on" },
          groups: ["partners.country"],
          blank: [],
        },
        ...answer,
      },
    );
  });
  await vi.waitFor(() => {
    expect(drawn.given.length).toBeGreaterThan(0);
  });
  return opened;
};
const last = () => drawn.given.at(-1) as Drawing;
const ask = (key: string) => {
  let opened: boolean | undefined;
  act(() => {
    opened = last().menu?.(key, { x: 10, y: 10 }, null, () => undefined);
  });
  return opened;
};
const items = () =>
  [...document.querySelectorAll("[role=menuitem]")].map(
    (each) => each.textContent,
  );

it("opens the page's own items for a row it gave the drawing, and sets the page's filter", async () => {
  const { router } = await show();
  expect(last().menus).toBe(true);
  expect(ask("SE")).toBe(true);
  expect(
    document.querySelector("[role=menu]")?.getAttribute("aria-label"),
  ).toBe("Actions for SE");
  expect(items()).toEqual([
    "Show over time",
    "Show the rows behind Sales",
    "Filter the page to SE",
  ]);
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>("[role=menuitem]")]
      .at(-1)
      ?.click();
    await Promise.resolve();
  });
  expect(router.state.location.search).toEqual({ country: ["SE"] });
});

it.each(["NO", "dk", "DK ", "__proto__", "partners.country", ""])(
  "opens nothing for %j, which is no key of its rows",
  async (key) => {
    await show();
    expect(ask(key)).toBe(false);
    expect(items()).toEqual([]);
  },
);

it("has no menu where the row came masked or the table has none", async () => {
  await show({ masked: ["partners.country"] });
  expect(last().menus).toBe(false);
  expect(ask("DK")).toBe(false);
  close();
  await show({}, { menu: false });
  expect(last().menus).toBe(false);
  expect(ask("DK")).toBe(false);
});
