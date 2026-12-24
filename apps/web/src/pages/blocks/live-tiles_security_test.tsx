/**
 * A tile an app answers (D17): the metric tiles never wait for the app, a key
 * that is masked or missing never leaves, and what the app sends is drawn as
 * text in its own tile or not at all.
 */
import { notifyManager } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { pageQuery, type Page } from "../data";
import { entityQuery } from "../entity";
import { pageFilters } from "../filters";
import { close, csvWritten, openAt, PAGE, SHELL, TODAY } from "../test-open";
import { tileQuery } from "./data";

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const SALES = { metric: "net_sales", dataset: "shop" };
const TILE = {
  data: {
    current: { value: 1200, columns: [], rows: [["1200"]] },
    comparison: null,
    spark: null,
  },
  label: "Net sales",
  format: "#,##0",
  direction: "higher" as const,
  value: 1200,
  comparison: null,
  spark: [],
};
const PARTNER = { name: "partner", dimension: "partners.id", value: "P-1" };
const APP = {
  app: "purchasing",
  label: "Purchasing",
  origin: "https://purchasing.example.com",
  contract: "trial-1",
};
/** One figure for the whole part. */
const TOTAL = {
  ...APP,
  part: "ad_spend",
  url: "https://purchasing.example.com/metrics-book/provides/ad_spend",
  columns: {
    today: { type: "integer" as const, label: "Spent today", unit: "EUR" },
  },
};
/** One figure for each partner. */
const KEYED = {
  ...APP,
  part: "on_order",
  url: "https://purchasing.example.com/metrics-book/provides/on_order",
  by: "partners.id",
  columns: { units: { type: "integer" as const, label: "On order" } },
};
const TOTAL_REF = { from: "purchasing.ad_spend", column: "today" };
const KEYED_REF = { from: "purchasing.on_order", column: "units" };
const HELD = {
  live_parts: {
    "purchasing.ad_spend": TOTAL,
    "purchasing.on_order": KEYED,
  },
};

afterEach(() => {
  close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const answered = (body: unknown) =>
  vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body)));

async function show({
  app,
  refs = [TOTAL_REF],
  live = HELD,
  parameter = null,
  masked,
  entity,
  search = "",
  blocks = 1,
}: {
  /** How many tile blocks the page has, all the same. */
  blocks?: number;
  app: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
  refs?: { from: string; column: string }[];
  live?: object;
  parameter?: Page["parameter"];
  /** The open entity's key came masked. */
  masked?: boolean;
  /** What the api answers the entity's own read, where the page lists them. */
  entity?: () => Promise<unknown>;
  search?: string;
}) {
  vi.stubGlobal("fetch", app);
  const token = vi.spyOn(api, "POST").mockImplementation(((path: string) =>
    path === "/api/v1/query" && entity !== undefined
      ? entity()
      : Promise.resolve({
          data: { token: "part-token", expires_at: 0, permissions: [] },
          response: new Response(),
        })) as never);
  const { client } = await openAt(
    `/pages/sales/overview${search}`,
    (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        ...live,
        parameter,
        sections: [
          {
            blocks: Array.from({ length: blocks }, () => ({
              kpi_tiles: { metrics: [SALES], live: refs },
            })),
          },
        ],
      });
      client.setQueryData(
        tileQuery(SALES, FILTERS, parameter, false).queryKey,
        TILE,
      );
      if (parameter !== null && masked === true)
        client.setQueryData(entityQuery(parameter, parameter.value).queryKey, {
          entities: [],
          cut: false,
          masked: true,
          by: [],
        });
    },
  );
  await act(async () => {
    for (let turn = 0; turn < 5; turn++)
      await new Promise<void>((resolve) => {
        notifyManager.schedule(resolve);
      });
  });
  return { client, token };
}

const sentToApps = (app: ReturnType<typeof answered>) =>
  app.mock.calls.filter(
    ([url]) => typeof url === "string" && url.includes("example.com"),
  );
const TOKEN = "/api/v1/apps/{name}/token";
const block = () => document.querySelector("[data-block=kpi_tiles]");
const said = () => block()?.textContent ?? "";
const tiles = () => [...(block()?.querySelectorAll("[data-live-tile]") ?? [])];
const values = () =>
  [...(block()?.querySelectorAll("[data-live-cell]") ?? [])].map(
    (cell) => cell.textContent,
  );

it("draws the metric tiles while the app hangs, and keeps the live tile's place", async () => {
  await show({ app: () => new Promise<Response>(() => undefined) });
  expect(said()).toContain("1,200");
  expect(tiles()).toHaveLength(1);
  const [tile] = tiles();
  expect(tile?.textContent).toContain("Spent today (EUR)");
  expect(tile?.textContent).toContain("Purchasing loading");
  expect(tile?.querySelector("[data-live-loading]")).not.toBeNull();
  // It stands after the metric tiles, with no link of its own.
  expect([...(block()?.querySelectorAll("[data-kpi-tile]") ?? [])].at(-1)).toBe(
    tile,
  );
  expect(tile?.querySelector("a")).toBeNull();
  expect(
    document
      .querySelector("[data-metric-count]")
      ?.getAttribute("data-metric-count"),
  ).toBe("2");
});

it("says after the tiles in its CSV that the live figures are not in it", async () => {
  await show({ app: answered({ rows: { "": { today: 1250 } } }) });
  const written = await csvWritten();
  expect(written).toBe(
    "metric,value,comparison,complete_days,complete_to\r\nNet sales,1200,,,2026-11-23\r\nLive columns from Purchasing are not in this file.,,,,\r\n",
  );
});

it("asks a part without `by` for the empty key, on any page", async () => {
  const app = answered({ rows: { "": { today: 1250 } } });
  const { token } = await show({ app });
  await vi.waitFor(() => {
    expect(values()).toEqual(["1,250"]);
  });
  expect(token).toHaveBeenCalledWith(
    TOKEN,
    expect.objectContaining({
      body: expect.objectContaining({ part: "ad_spend" }) as unknown,
    }),
  );
  expect(sentToApps(app)).toHaveLength(1);
  expect(sentToApps(app)[0]?.[1]?.body).toBe(
    JSON.stringify({ contract: "trial-1", keys: [""] }),
  );
  expect(said()).toMatch(/Purchasing live \d{2}:\d{2}/u);
  expect(
    block()?.querySelector('button[aria-label="Refresh Purchasing"]'),
  ).not.toBeNull();
});

it("asks a part with `by` about the open entity", async () => {
  const app = answered({ rows: { "P-1": { units: 7 } } });
  await show({ app, refs: [KEYED_REF], parameter: PARTNER });
  await vi.waitFor(() => {
    expect(values()).toEqual(["7"]);
  });
  expect(sentToApps(app)[0]?.[1]?.body).toBe(
    JSON.stringify({ contract: "trial-1", keys: ["P-1"] }),
  );
});

/** A page that lists its entities, so the open one is read before its key goes. */
const LISTED = {
  ...PARTNER,
  choices: { dataset: "shop", label: "partners.partner_name" },
};
const keyed = (
  app: ReturnType<typeof answered>,
  entity: () => Promise<unknown>,
) => show({ app, refs: [KEYED_REF], parameter: LISTED, entity });

it("sends no key while the entity's read has not answered", async () => {
  const app = answered({ rows: {} });
  const { token } = await keyed(app, () => new Promise(() => undefined));
  expect(tiles()[0]?.querySelector("[data-live-loading]")).not.toBeNull();
  expect(sentToApps(app)).toEqual([]);
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  expect(said()).toContain("1,200");
});

it("sends no key after the entity's read failed, and offers it again", async () => {
  const app = answered({ rows: {} });
  const { token } = await keyed(app, () =>
    Promise.resolve({
      error: { error: "unavailable", message: "The read failed." },
      response: new Response(null, { status: 500 }),
    }),
  );
  await vi.waitFor(() => {
    expect(tiles()[0]?.querySelector("[data-live-silent]")).not.toBeNull();
  });
  expect(tiles()[0]?.textContent).toContain("Try again");
  expect(values()).toEqual(["Unknown"]);
  expect(sentToApps(app)).toEqual([]);
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  expect(said()).toContain("1,200");
});

it("sends the key once the entity's read says it is not masked", async () => {
  const app = answered({ rows: { "P-1": { units: 7 } } });
  await keyed(app, () =>
    Promise.resolve({
      data: {
        total_rows: 1,
        columns: [],
        result: {
          fields: ["entity_key", "entity_name"],
          records: [["P-1", "Alder"]],
        },
        masked_fields: [],
      },
      response: new Response(),
    }),
  );
  await vi.waitFor(() => {
    expect(values()).toEqual(["7"]);
  });
  expect(sentToApps(app)[0]?.[1]?.body).toBe(
    JSON.stringify({ contract: "trial-1", keys: ["P-1"] }),
  );
});

it.each([
  [
    "masked",
    { parameter: PARTNER, masked: true },
    "Columns from Purchasing are left out: this page's key is masked.",
  ],
  [
    "not there",
    { parameter: null },
    "Columns from Purchasing are left out: this page has no key to ask with.",
  ],
  [
    "of another dimension",
    { parameter: { ...PARTNER, dimension: "orders.country" } },
    "Columns from Purchasing are left out: this page has no key to ask with.",
  ],
])("sends nothing for a key that is %s, and says so", async (_, page, line) => {
  const app = answered({ rows: {} });
  const { token } = await show({ app, refs: [KEYED_REF], ...page });
  expect(said()).toContain(line);
  expect(tiles()).toEqual([]);
  expect(sentToApps(app)).toEqual([]);
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  expect(said()).toContain("1,200");
});

it.each([
  ["a wrong type", { rows: { "": { today: "many" } } }],
  ["another shape", []],
])("says inside the tile the app isn't answering after %s", async (_, body) => {
  await show({ app: answered(body) });
  await vi.waitFor(() => {
    expect(tiles()[0]?.textContent).toContain("Purchasing isn't answering");
  });
  expect(tiles()[0]?.textContent).toContain("Try again");
  expect(values()).toEqual(["Unknown"]);
  expect(said()).toContain("1,200");
  expect(said()).not.toContain("many");
});

it.each([
  [
    "lacked",
    {},
    "What comes from Purchasing is left out here: you don't have access to it.",
  ],
  [
    "tagged",
    { live_tagged: ["purchasing.ad_spend"] },
    "Columns from Purchasing are left out: what names these rows is tagged.",
  ],
])(
  "draws no tile for a part that is %s, and one line",
  async (_, why, line) => {
    const app = answered({ rows: {} });
    const { token } = await show({
      app,
      live: {
        live_left_out: [{ app: "purchasing", label: "Purchasing" }],
        ...why,
      },
    });
    expect(said()).toContain(line);
    expect(block()?.querySelectorAll("[data-live-note]")).toHaveLength(1);
    expect(tiles()).toEqual([]);
    expect(sentToApps(app)).toEqual([]);
    expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  },
);

it.each([
  ["a null", { rows: { "": { today: null } } }, "None"],
  ["nothing of it", { rows: {} }, "Unknown"],
])("writes %s the app answered as it is", async (_, body, shown) => {
  await show({ app: answered(body) });
  await vi.waitFor(() => {
    expect(values()).toEqual([shown]);
  });
});

it("says once for the page what an app's access leaves out", async () => {
  await show({
    app: answered({ rows: {} }),
    live: {
      live_left_out: [{ app: "purchasing", label: "Purchasing" }],
    },
    blocks: 2,
  });
  const notes = document.querySelectorAll("[data-live-note]");
  expect(notes).toHaveLength(1);
  // Under the first block that lost something.
  expect(block()?.querySelectorAll("[data-live-note]")).toHaveLength(1);
});

it("is not in a file", async () => {
  const app = answered({ rows: {} });
  // A file draws only the blocks of a page that offers its format.
  const { token } = await show({
    app,
    search: "?export=pdf",
    live: { ...HELD, exports: ["pdf"] },
  });
  await vi.waitFor(() => {
    expect(said()).toContain(
      "Live columns from Purchasing are not in this file.",
    );
  });
  expect(tiles()).toEqual([]);
  expect(sentToApps(app)).toEqual([]);
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
});

it("keeps the focus on a tile's button through a Try again", async () => {
  let fail = true;
  const app = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json(fail ? [] : { rows: { "": { today: 5 } } })),
  );
  await show({ app });
  await vi.waitFor(() => {
    expect(tiles()[0]?.textContent).toContain("Try again");
  });
  const again = tiles()[0]?.querySelector("button");
  again?.focus();
  fail = false;
  act(() => {
    again?.click();
  });
  await vi.waitFor(() => {
    expect(values()).toEqual(["5"]);
  });
  expect(document.activeElement).toBe(again);
});
