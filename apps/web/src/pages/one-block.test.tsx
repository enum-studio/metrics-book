import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { MapPoint } from "../charts/map-layout";
import { mapQuery } from "./blocks/map/data";
import { tableQuery } from "./blocks/table/data";
import { pageQuery, type Page } from "./data";
import { pageFilters } from "./filters";
import { OneBlock, useOneBlock } from "./one-block";
import { close, openAt, PAGE, SHELL, TODAY } from "./test-open";

// A block drawn away from its page, as an answer in search and Your space draw
// it: its controls work, and the reader stays on the screen it is drawn on.

const OTHER = "sales/other";
const NONE = {};
function Drawn({ path }: { path: string }) {
  return (
    <section data-of={path}>
      <OneBlock one={useOneBlock(path, "0.0", NONE)} name="the block" />
    </section>
  );
}
// The search route's own rules for its address, over two blocks of two pages.
vi.mock("../search/page", () => ({
  default: () => (
    <>
      <Drawn path={PAGE.path} />
      <Drawn path={OTHER} />
    </>
  ),
}));
vi.mock("../charts/map", () => ({
  default: ({ points }: { points: readonly MapPoint[] }) => (
    <div data-chart>{points.map(({ label }) => label).join(", ")}</div>
  ),
}));
// The page opens through the whole app, which is slow on a busy machine.
vi.setConfig({ testTimeout: 60000 });
afterEach(close);

const SALES = { dataset: "shop", metric: "sales" };
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday", shown: PAGE.filters },
);
const AT = "/search?q=sales";

const settle = async () => {
  for (let round = 0; round < 4; round++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
/** The search page with this block of one page, and the same of another beside it. */
const show = async (
  block: Record<string, unknown>,
  seed: (client: QueryClient) => void = () => undefined,
) => {
  const { router } = await openAt(AT, (client) => {
    for (const path of [PAGE.path, OTHER])
      client.setQueryData(pageQuery(path).queryKey, {
        ...PAGE,
        path,
        days: undefined,
        sections: [{ blocks: [block] }],
      } as unknown as Page);
    seed(client);
  });
  const ready = `[data-of="${OTHER}"] [data-block] :is(button, select)`;
  await vi.waitFor(
    async () => {
      await settle();
      expect(document.querySelector(ready)).not.toBeNull();
    },
    { timeout: 20_000 },
  );
  return router;
};
const within = <Found extends Element>(path: string, selector: string) => [
  ...document.querySelectorAll<Found>(`[data-of="${path}"] ${selector}`),
];
const click = async (button: HTMLElement | undefined) => {
  if (button === undefined) throw new Error("There is no such button");
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
  await settle();
};

it("shows a trend as its table, and stays on the screen it is drawn on", async () => {
  const router = await show({ trend: { metrics: [SALES] } });
  const view = (path: string) =>
    within(path, "[data-trend-view] button[aria-pressed=true]").map((each) =>
      each.getAttribute("aria-label"),
    );
  expect(view(PAGE.path)).toEqual(["Chart"]);
  await click(within<HTMLElement>(PAGE.path, "button[aria-label=Table]").at(0));
  expect(view(PAGE.path)).toEqual(["Table"]);
  // The other page's block at the same place keeps its own.
  expect(view(OTHER)).toEqual(["Chart"]);
  expect(router.state.location.href).toBe(AT);
  await click(within<HTMLElement>(PAGE.path, "button[aria-label=Chart]").at(0));
  expect(view(PAGE.path)).toEqual(["Chart"]);
});

it("sorts a table, and stays on the screen it is drawn on", async () => {
  const table = {
    rows: "partners.country",
    columns: [{ metric: "sales", dataset: "shop" }],
  };
  const router = await show({ table }, (client) => {
    client.setQueryData(
      tableQuery(table, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { "partners.country": "DK", sales: 30 },
          { "partners.country": "SE", sales: 20 },
          { "partners.country": "NO", sales: 10 },
        ],
        key: "partners.country",
        types: {},
        data: { columns: [], rows: [] },
        formats: {},
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
  });
  const rows = (path: string) =>
    within(path, "tbody tr.data-row").map((row) =>
      row.firstElementChild?.textContent.trim(),
    );
  expect(rows(PAGE.path)).toEqual(["DK", "SE", "NO"]);
  await click(within<HTMLElement>(PAGE.path, "thead button").at(0));
  expect(rows(PAGE.path)).toEqual(["DK", "NO", "SE"]);
  expect(rows(OTHER)).toEqual(["DK", "SE", "NO"]);
  expect(router.state.location.href).toBe(AT);
});

it("moves a map to a chosen place, and stays on the screen it is drawn on", async () => {
  const map = {
    points: "stores.location_id",
    latitude: "stores.latitude",
    longitude: "stores.longitude",
    label: "stores.store_name",
    metrics: [SALES],
    places: [
      {
        name: "Lisbon",
        bounds: { west: -9.3, south: 38.6, east: -9, north: 38.9 },
      },
      {
        name: "Porto",
        bounds: { west: -8.7, south: 41.1, east: -8.5, north: 41.2 },
      },
    ],
  };
  const point = (key: string, latitude: number, longitude: number) => ({
    key,
    label: `Store ${key}`,
    latitude,
    longitude,
    category: null,
    value: 10,
  });
  const router = await show({ map }, (client) => {
    client.setQueryData(
      mapQuery(SALES, map, FILTERS, null, "current").queryKey,
      {
        points: [point("1", 38.7, -9.1), point("2", 41.15, -8.6)],
        missing: 0,
        capped: false,
        label: "Sales",
        format: "#,##0",
        direction: null,
        dated: true,
        amount: true,
        csv: "/api/v1/query-results/map.csv",
        data: { columns: [], rows: [] },
      },
    );
  });
  const [picker] = within<HTMLSelectElement>(
    PAGE.path,
    "select[aria-label=City]",
  );
  expect(picker?.value).toBe("Lisbon");
  await act(async () => {
    if (picker === undefined) return;
    Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      "value",
    )?.set?.call(picker, "Porto");
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
  const chosen = (path: string) =>
    within<HTMLSelectElement>(path, "select[aria-label=City]").map(
      ({ value }) => value,
    );
  expect(chosen(PAGE.path)).toEqual(["Porto"]);
  expect(chosen(OTHER)).toEqual(["Lisbon"]);
  expect(router.state.location.href).toBe(AT);
});
