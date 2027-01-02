/**
 * A drawn table's menu: the drawing names a row by its key, and the page finds
 * that row among those it gave the drawing and writes every item itself.
 */
import { act, useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { datasetQuery } from "../../../catalog/dataset/queries";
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

/** What the page's answer says of the metric: one row's number is its own. */
const DESCRIPTORS = {
  "shop.sales": {
    label: null,
    format: null,
    tags: [],
    values: { date: "orders.ordered_on" },
    row: { own: true, listed: true },
  },
};

const show = async (answer = {}, inputs = {}) => {
  const table = { ...INPUTS, ...inputs };
  const opened = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      metric_descriptors: { viewer: "person:viewer", items: DESCRIPTORS },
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
        DESCRIPTORS,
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

/** An event the browser counts as made at this time. */
const made = (event: Event, at: number) =>
  Object.defineProperty(event, "timeStamp", { value: at });
/** The menu is on the screen: two frames on. */
const painted = () => act(() => new Promise((done) => setTimeout(done, 60)));

/** The reader's press on the last item, once the menu takes one (SETTLE_MS). */
const pressLast = async () => {
  await painted();
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>("[role=menuitem]")]
      .at(-1)
      ?.dispatchEvent(
        made(
          new MouseEvent("click", { bubbles: true }),
          performance.now() + 600,
        ),
      );
    await Promise.resolve();
  });
};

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
  await pressLast();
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

it("takes no click and no key in a menu that has just opened, nor a key held since before", async () => {
  const { router } = await show();
  const at = performance.now();
  vi.spyOn(performance, "now").mockReturnValue(at);
  expect(ask("SE")).toBe(true);
  await painted();
  const item = [
    ...document.querySelectorAll<HTMLElement>("[role=menuitem]"),
  ].at(-1);
  /** A press of the pointer that begins and ends so long after the menu was seen. */
  const press = (from: number, to: number) => {
    act(() => {
      item?.dispatchEvent(
        made(new Event("pointerdown", { bubbles: true }), at + from),
      );
    });
    act(() => {
      item?.dispatchEvent(
        made(new MouseEvent("click", { bubbles: true }), at + to),
      );
    });
  };
  const key = (name: string, after: number, repeat = false) =>
    item?.dispatchEvent(
      made(
        new KeyboardEvent("keydown", {
          key: name,
          repeat,
          bubbles: true,
          cancelable: true,
        }),
        at + after,
      ),
    );
  press(0, 60);
  // One that began before the menu took any, and was held.
  press(400, 700);
  expect(key("Enter", 300)).toBe(false);
  expect(key(" ", 300)).toBe(false);
  expect(key("Enter", 900, true)).toBe(false);
  expect(items()).toHaveLength(3);
  expect(router.state.location.search).toEqual({});
  // The browser presses an item for a key nobody stopped.
  expect(key("Enter", 900)).toBe(true);
  press(800, 860);
  expect(items()).toEqual([]);
  vi.restoreAllMocks();
});

it("has no menu for a key that two of its rows share", async () => {
  await show({
    rows: [
      { "partners.country": "DK", "orders.channel": "web", sales: 30 },
      { "partners.country": "DK", "orders.channel": "store", sales: 20 },
      { "partners.country": "SE", "orders.channel": "web", sales: 10 },
    ],
    behind: {
      dataset: "shop",
      dates: { shop: "orders.ordered_on" },
      groups: ["partners.country", "orders.channel"],
      blank: [],
    },
  });
  expect(ask("DK")).toBe(false);
  expect(items()).toEqual([]);
  expect(ask("SE")).toBe(true);
});

it("asks for the rows' dataset with the first menu, and splits by the table's own breakdown in the sheet", async () => {
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  const { client } = await show(
    {},
    { breakdown: { by: "partners.city", kind: "one" } },
  );
  const key = datasetQuery("shop").queryKey;
  client.setQueryDefaults(key, { enabled: true });
  expect(client.getQueryState(key)?.fetchStatus).toBe("idle");
  expect(ask("DK")).toBe(true);
  // Nobody can tell whether the script draws a row's parts.
  const before = items();
  expect(before.join()).not.toContain("plit by");
  expect(client.getQueryState(key)?.fetchStatus).toBe("fetching");
  act(() => {
    client.setQueryData(key, {
      dimensions: [],
      models: [{ name: "partners", fields: [{ name: "city" }] }],
    } as never);
  });
  // The answer reaches the table a turn later.
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(items()).toEqual([...before, "Split by city"]);
  vi.unstubAllGlobals();
});

it("has no menu where the row came masked or the table has none", async () => {
  await show({ masked: ["partners.country"] });
  expect(last().menus).toBe(false);
  expect(ask("DK")).toBe(false);
  close();
  await show({}, { menu: false });
  expect(last().menus).toBe(false);
  expect(ask("DK")).toBe(false);
});
