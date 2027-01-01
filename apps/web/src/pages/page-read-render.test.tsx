import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { freshWindow } from "../api/answer-cache";
import { HEADER_BLOCK, partNames } from "@metrics-book/charts/page-queries";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { publishHover } from "../charts/hover-sync";
import { treeQuery, type Tree } from "../api/catalog";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "./data";
import { pageReadQuery, useSameDays, type PageReadSnapshot } from "./page-read";
import { presentQuery } from "./present";
import { reachLine, reachReasons } from "./reach";
import { close, DAYS, openAt, OVER, PAGE } from "./test-open";

const served = vi.hoisted(() => ({
  answer: undefined as ((request: Request) => Promise<Response>) | undefined,
}));
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => {
        if (served.answer === undefined) throw new Error("no answer set");
        return served.answer(request);
      },
    }),
  };
});
// ECharts needs a real layout; the map's chart is a stand-in that shows the
// points the block hands it.
vi.mock("../charts/map", () => ({
  default: (props: {
    points: readonly { label: string; value: unknown }[];
    metric: string;
  }) => (
    <div
      data-chart
      data-metric={props.metric}
      data-points={props.points
        .map((point) => `${point.label}=${String(point.value)}`)
        .join("|")}
    />
  ),
}));
// So is the line chart: without the page's palette.css the real one throws,
// and takes its block down, as soon as its code has loaded.
vi.mock("../charts/line", () => ({ LineView: () => <div data-line /> }));
afterEach(() => {
  close();
  served.answer = undefined;
});

const SALES = { dataset: "shop", metric: "net_sales" };
const ORDERS = { dataset: "shop", metric: "orders" };
const DESCRIBED = {
  format: "#,##0",
  tags: [],
  values: { date: "orders.ordered_at" },
};

const answer = (value: number) => ({
  columns: [
    {
      name: "value",
      adhoc: true,
      fieldName: "value",
      isMeasure: true,
      label: "value",
    },
  ],
  result: { fields: ["value"], records: [[value]] },
  result_id: `result-${String(value)}`,
  next_cursor: null,
  has_more: false,
  total_rows: 1,
});
/** The page's read, its path encoded as one parameter like the page's own address. */
const READ = "/api/v1/pages/sales%2Foverview/read";
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

/** A series answer: one point per bucket. */
const series = (points: readonly (readonly [string, number])[]) => ({
  ...answer(0),
  columns: [],
  result: { fields: ["bucket", "value"], records: points.map((p) => [...p]) },
});

/**
 * Opens a page of a tile block above a notice block, or of the blocks given.
 * Its read answers from a body the test writes to; any other data request
 * fails the test unless `query` answers `/api/v1/query`.
 */
async function openPage({
  at = "/pages/sales/overview",
  blocks = [
    { kpi_tiles: { metrics: [SALES] } },
    { notice: { metric: ORDERS, text: "Orders so far: {value}." } },
  ],
  query,
  page: extra = {},
  seed,
}: {
  at?: string;
  blocks?: Page["sections"][number]["blocks"];
  query?: (body: unknown, signal: AbortSignal) => unknown;
  page?: Partial<Page>;
  /** Seeds what the blocks read besides the page read, such as the catalog tree. */
  seed?: (client: QueryClient) => void;
} = {}) {
  const encoder = new TextEncoder();
  let control!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      control = controller;
    },
  });
  const requests: { path: string; body: unknown }[] = [];
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    // Recording the visit is no data read.
    if (path === "/api/v1/me/recents")
      return new Response(null, { status: 204 });
    const sent: unknown = await request.json();
    requests.push({ path, body: sent });
    if (path === "/api/v1/query" && query !== undefined) {
      const answer = await Promise.resolve(query(sent, request.signal));
      return answer instanceof Response ? answer : Response.json(answer);
    }
    if (path !== READ) throw new Error(`The page asked for ${path}`);
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson" },
    });
  };
  const page: Page = {
    ...PAGE,
    days: OVER,
    metric_descriptors: {
      viewer: "person:viewer",
      items: {
        "shop.net_sales": { ...DESCRIBED, label: "Net sales" },
        "shop.orders": { ...DESCRIBED, label: "Orders" },
      },
    },
    sections: [{ blocks }],
    ...extra,
  };
  await openAt(at, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
    // The page's read and the blocks' own queries run; the rest is seeded.
    for (const name of ["read", "tile", "notice", "trend", "map"])
      client.setQueryDefaults(["pages", name], { enabled: true });
    seed?.(client);
  });
  return {
    requests,
    async write(text: string) {
      await act(async () => {
        control.enqueue(encoder.encode(text));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
  };
}

const tile = () => document.querySelector("[data-kpi-value]")?.textContent;
const notice = () => document.querySelector("[data-block=notice]");

const priorWeeklyQuery = {
  dataset: "shop",
  aql: "explore { dimensions { bucket: calendar.reviewed_day | week() } measures { value: net_sales } filters { calendar.reviewed_day >= @2026-11-01, calendar.reviewed_day <= @2026-11-11 } sorts { bucket asc } }",
  input: {
    filters: [{ field: "shops.market", operator: "is", values: ["DK"] }],
    conditions: [],
    sorts: [],
    dateDrills: [],
  },
  limit: 1000,
  page_size: 1000,
};

const tileLines = [
  line({
    deferred: [
      { block: "0.0", part: "tile:0:previous_spark", query: priorWeeklyQuery },
    ],
  }),
  line({ block: "0.0", part: "tile:0:current", answer: answer(100) }),
  line({ block: "0.0", part: "tile:0:comparison", answer: answer(80) }),
  line({
    block: "0.0",
    part: "tile:0:spark",
    answer: series([["2026-11-02", 50]]),
  }),
  line({ done: true, queries: 2 }),
].join("");

it("replays the server-planned weekly series across midnight when the page omits period and comparison controls", async () => {
  const page = await openPage({
    blocks: [{ kpi_tiles: { metrics: [SALES], sparkline: true } }],
    page: { filters: [] },
    query: () => series([["2026-10-05", 40]]),
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  expect(page.requests[0]?.body).toMatchObject({
    inline_complete: true,
    defer_kpi_comparison_series: true,
  });
  await page.write(tileLines);
  await vi.waitFor(() => {
    expect(tile()).toBe("100");
  });
  expect(page.requests).toHaveLength(1);
  const link = document.querySelector<HTMLElement>("[data-kpi-link]");
  if (!link) throw new Error("Missing KPI link");
  vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
  act(() => {
    link.focus();
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-kpi-hint]")?.textContent).toContain(
      "biggest gap",
    );
  });
  expect(page.requests[1]).toEqual({
    path: "/api/v1/query",
    body: priorWeeklyQuery,
  });
  act(() => {
    link.blur();
    link.focus();
  });
  expect(page.requests).toHaveLength(2);
});

it("keeps early pointer intent, retries failed weekly detail on re-entry and keeps the KPI", async () => {
  let attempts = 0;
  const page = await openPage({
    blocks: [{ kpi_tiles: { metrics: [SALES], sparkline: true } }],
    query: () =>
      ++attempts === 1
        ? Response.json({ code: "busy", message: "Busy" }, { status: 503 })
        : series([["2026-10-05", 40]]),
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  const card = document.querySelector<HTMLElement>("[data-kpi-tile]");
  if (!card) throw new Error("Missing KPI");
  const pointer = (kind: string) => {
    act(() => {
      card.dispatchEvent(new MouseEvent(kind, { bubbles: true }));
    });
  };
  pointer("pointerover");
  await page.write(tileLines);
  await vi.waitFor(() => {
    expect(card.querySelector("[data-block-unavailable]")).not.toBeNull();
  });
  expect(tile()).toBe("100");
  pointer("pointerout");
  pointer("pointerover");
  await vi.waitFor(() => {
    expect(card.querySelector("[data-kpi-hint]")?.textContent).toContain(
      "biggest gap",
    );
  });
  expect(attempts).toBe(2);
});

it("reads a matching linked week's comparison and cancels it when the page is left", async () => {
  let active: AbortSignal | undefined;
  const page = await openPage({
    blocks: [{ kpi_tiles: { metrics: [SALES], sparkline: true } }],
    query: (_body, signal) => {
      active = signal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Page left", "AbortError"));
          },
          { once: true },
        );
      });
    },
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  await page.write(tileLines);
  await vi.waitFor(() => {
    expect(tile()).toBe("100");
  });
  const point = {
    date: "2026-11-02",
    range: { start: "2026-11-01", end: "2026-11-24" },
  };
  try {
    act(() => {
      publishHover({ ...point, grain: "month" });
    });
    expect(active).toBeUndefined();
    act(() => {
      publishHover({ ...point, grain: "week" });
    });
    await vi.waitFor(() => {
      expect(active?.aborted).toBe(false);
    });
    expect(tile()).toBe("50");
    close();
    await vi.waitFor(() => {
      expect(active?.aborted).toBe(true);
    });
  } finally {
    act(() => {
      publishHover(null);
    });
  }
});

it("draws a block as soon as its parts land, while a block lower down still waits for its own", async () => {
  const page = await openPage();
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  expect(notice()?.querySelector("[data-loading]")).not.toBeNull();
  // A line split across chunks is read once its end arrives.
  const first = line({
    block: "0.0",
    part: "tile:0:current",
    answer: answer(1200),
  });
  await page.write(first.slice(0, 20));
  expect(tile()).toBeUndefined();
  await page.write(
    first.slice(20) +
      line({ block: "0.0", part: "tile:0:comparison", answer: answer(1000) }),
  );
  await vi.waitFor(() => {
    expect(tile()).toBe("1,200");
  });
  // No done line yet: the notice is still waiting for its part.
  expect(notice()?.querySelector("[data-loading]")).not.toBeNull();
  await page.write(
    line({ block: "0.1", part: "notice:current", answer: answer(42) }) +
      line({ done: true, queries: 2, timings: [] }),
  );
  await vi.waitFor(() => {
    expect(notice()?.textContent).toBe("Orders so far: 42.");
  });
  // One read for the whole page, and no block asked for its own query.
  expect(page.requests).toEqual([
    {
      path: READ,
      body: { inline_complete: true, defer_kpi_comparison_series: true },
    },
  ]);
});

/** The names of the marks of figures that do not follow the page, within one part of it. */
const marks = (within: ParentNode | null | undefined = document) =>
  [...(within?.querySelectorAll("[data-reach] button") ?? [])].map((button) =>
    button.getAttribute("aria-label"),
  );
const ORDERS_EVERYWHERE = {
  block: "0.0",
  ...ORDERS,
  field: "partners.country",
  kind: "filter",
  filter: "country",
};
const twoTilesAndNotice: Page["sections"][number]["blocks"] = [
  { kpi_tiles: { metrics: [SALES, ORDERS] } },
  { notice: { metric: ORDERS, text: "Orders so far: {value}." } },
];
const twoTilesAndNoticeLines = [
  ...["tile:0:current", "tile:0:comparison"].map((part) =>
    line({ block: "0.0", part, answer: answer(1200) }),
  ),
  ...["tile:1:current", "tile:1:comparison"].map((part) =>
    line({ block: "0.0", part, answer: answer(42) }),
  ),
  line({ block: "0.1", part: "notice:current", answer: answer(42) }),
].join("");

it("marks the one tile and the block whose metric does not follow the page, once the read's last line says so", async () => {
  const page = await openPage({ blocks: twoTilesAndNotice });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  await page.write(twoTilesAndNoticeLines);
  await vi.waitFor(() => {
    expect(notice()?.textContent).toBe("Orders so far: 42.");
  });
  expect(marks()).toEqual([]);
  await page.write(
    line({
      done: true,
      queries: 3,
      unapplied: [
        ORDERS_EVERYWHERE,
        { ...ORDERS_EVERYWHERE, kind: "period", filter: "period" },
        { ...ORDERS_EVERYWHERE, block: "0.1", kind: "rows" },
      ],
    }),
  );
  await vi.waitFor(() => {
    expect(marks().length).toBeGreaterThan(0);
  });
  const said =
    "Orders is not filtered by Country and not limited to the period.";
  const [sales, orders] = document.querySelectorAll("[data-kpi-tile]");
  expect(marks(sales)).toEqual([]);
  expect(marks(orders)).toEqual([said]);
  // No button stands in the tile's link.
  expect(document.querySelector(".kpi-link [data-reach]")).toBeNull();
  // The tiles say it themselves, so their block has no mark of its own.
  expect(marks(document.querySelector("[data-block=kpi_tiles]"))).toEqual([
    said,
  ]);
  expect(marks(notice())).toEqual([
    "Orders shows the same total in every row: it does not split by Country.",
  ]);
  // A press opens the reasons, a line each.
  act(() => {
    orders?.querySelector<HTMLElement>("[data-reach] button")?.click();
  });
  expect(
    [...(orders?.querySelectorAll("[data-hint-text] > span") ?? [])].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Not filtered by Country.", "Not limited to the period."]);
  // Printed from the browser, the words stand under the block.
  const note = notice()?.querySelector("[data-reach-note]");
  expect(note?.classList).toContain("print-only");
});

it("draws no mark and no note when every figure follows the page", async () => {
  const page = await openPage({ blocks: twoTilesAndNotice });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  await page.write(
    twoTilesAndNoticeLines + line({ done: true, queries: 3, unapplied: [] }),
  );
  await vi.waitFor(() => {
    expect(notice()?.textContent).toBe("Orders so far: 42.");
  });
  expect(document.querySelector("[data-reach], [data-reach-note]")).toBeNull();
});

it("marks a trend once, in its row of controls, with a line for each metric", async () => {
  const page = await openPage({
    blocks: [
      {
        trend: {
          metrics: [{ ...SALES, label: "Shop sales" }, ORDERS],
          compare: false,
          annotations: false,
        },
      },
    ],
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  await page.write(
    line({
      block: "0.0",
      part: "trend:0:current",
      answer: series([["2026-10-01", 1200]]),
    }) +
      line({
        done: true,
        queries: 1,
        unapplied: [{ ...ORDERS_EVERYWHERE, ...SALES }, ORDERS_EVERYWHERE],
      }),
  );
  await vi.waitFor(() => {
    expect(marks()).toEqual([
      "Shop sales is not filtered by Country. Orders is not filtered by Country.",
    ]);
  });
  expect(
    document.querySelector("[data-block=trend] [data-tools] [data-reach]"),
  ).not.toBeNull();
});

it.each([
  ["a day that is over", OVER],
  ["a running day", DAYS],
  [
    "a source that is behind",
    { ...DAYS, late: { "shop.orders": "2026-11-20" } },
  ],
])(
  "marks an entity page's fact that does not follow a filter, and no other, on %s",
  async (_, days) => {
    const fact = (metric: typeof SALES) =>
      partNames.period(partNames.figure(metric), "current");
    const page = await openPage({
      blocks: [],
      page: {
        parameter: { name: "partner", dimension: "partners.id", value: "P-1" },
        header: { dataset: "shop", facts: [SALES, ORDERS] },
        days,
      },
      seed: (client) => {
        for (const name of ["header", "header-figure"])
          client.setQueryDefaults(["pages", name], { enabled: true });
      },
    });
    await vi.waitFor(() => {
      expect(page.requests).toHaveLength(1);
    });
    await page.write(
      line({ block: HEADER_BLOCK, part: fact(SALES), answer: answer(1200) }) +
        line({ block: HEADER_BLOCK, part: fact(ORDERS), answer: answer(42) }) +
        line({
          done: true,
          queries: 2,
          unapplied: [
            { ...ORDERS_EVERYWHERE, block: HEADER_BLOCK, filter: "partner" },
          ],
        }),
    );
    await vi.waitFor(() => {
      expect(
        [...document.querySelectorAll("[data-page-facts] dd")].map((each) =>
          marks(each),
        ),
      ).toEqual([[], ["Orders is not filtered by Partner."]]);
    });
  },
);

it("leaves out a tile that cannot apply to the entity and names it under the tiles, only where it read no number", async () => {
  const none = {
    ...answer(0),
    result: { fields: ["value"], records: [[null]] },
  };
  const entity = (value: unknown, more: object = {}) =>
    line({
      block: HEADER_BLOCK,
      part: partNames.entity,
      answer: {
        ...answer(0),
        columns: [],
        result: {
          fields: ["entity_key", "value_0"],
          records: [["P-1", value]],
        },
        ...more,
      },
    });
  const tileLine = (index: number, part: string, said: object) =>
    line({ block: "0.0", part: `tile:${String(index)}:${part}`, ...said });
  const refused = (block: string, part: string) =>
    line({
      block,
      part,
      error: { status: 403, code: "masked_field_use", message: "No" },
    });
  const masked = (field: string) => ({
    masked_fields: [{ field, tag: "fin", mask: "null" }],
  });
  const LINE = "Doesn't apply here: Orders";
  const cases: [string, string, string[], string | undefined][] = [
    ["no", entity(false), [], LINE],
    ["yes", entity(true), [], undefined],
    ["no answer", entity(null), [], undefined],
    ["a masked field", entity(false, masked("value_0")), [], undefined],
    ["a refused field", refused(HEADER_BLOCK, partNames.entity), [], undefined],
    [
      "a number",
      entity(false),
      [tileLine(1, "current", { answer: answer(0) })],
      undefined,
    ],
    [
      "a number before",
      entity(false),
      [tileLine(1, "comparison", { answer: answer(7) })],
      undefined,
    ],
    [
      "a masked number",
      entity(false),
      [tileLine(1, "current", { answer: { ...none, ...masked("value") } })],
      undefined,
    ],
    [
      "a withheld number",
      entity(false),
      [refused("0.0", "tile:1:current")],
      undefined,
    ],
  ];
  for (const [name, header, over, said] of cases) {
    const page = await openPage({
      blocks: [
        {
          kpi_tiles: {
            metrics: [
              SALES,
              {
                ...ORDERS,
                applies_when: { field: "partners.has_shop", values: [true] },
              },
            ],
          },
        },
      ],
      page: {
        parameter: { name: "partner", dimension: "partners.id", value: "P-1" },
        header: { dataset: "shop", facts: [], applies: ["partners.has_shop"] },
      },
      seed: (client) => {
        client.setQueryDefaults(["pages", "header"], { enabled: true });
      },
    });
    await vi.waitFor(() => {
      expect(page.requests).toHaveLength(1);
    });
    const tiles = [
      tileLine(0, "current", { answer: answer(100) }),
      tileLine(0, "comparison", { answer: answer(80) }),
      ...["current", "comparison"].flatMap((part) =>
        over.some((each) => each.includes(`tile:1:${part}`))
          ? []
          : [tileLine(1, part, { answer: none })],
      ),
      ...over,
    ];
    await page.write(tiles.join(""));
    // Nothing is said of the tile before the entity's own row is here.
    expect(document.querySelector("[data-tiles-left-out]"), name).toBeNull();
    await page.write(header + line({ done: true, queries: 3 }));
    await vi.waitFor(() => {
      expect(document.querySelector("[data-loading]"), name).toBeNull();
      expect(
        document.querySelector("[data-tiles-left-out]")?.textContent,
        name,
      ).toBe(said);
    });
    const tilesDrawn = [...document.querySelectorAll("[data-kpi-tile]")].map(
      (tile) => tile.querySelector("[data-kpi-label]")?.textContent,
    );
    // A withheld number keeps its tile, which does not say which it is.
    expect(tilesDrawn, name).toEqual(
      said !== undefined
        ? ["Net sales"]
        : ["Net sales", name === "a withheld number" ? undefined : "Orders"],
    );
    // The row is laid out by the tiles it draws.
    expect(
      document
        .querySelector("[data-metric-count]")
        ?.getAttribute("data-metric-count"),
      name,
    ).toBe(String(tilesDrawn.length));
    close();
  }
});

it("keeps the tile of a metric without a date, whose number was never read", async () => {
  const page = await openPage({
    blocks: [
      {
        kpi_tiles: {
          metrics: [
            SALES,
            {
              ...ORDERS,
              applies_when: { field: "partners.has_shop", values: [true] },
            },
          ],
        },
      },
    ],
    page: {
      parameter: { name: "partner", dimension: "partners.id", value: "P-1" },
      header: { dataset: "shop", facts: [], applies: ["partners.has_shop"] },
      metric_descriptors: {
        viewer: "person:viewer",
        items: {
          "shop.net_sales": { ...DESCRIBED, label: "Net sales" },
          "shop.orders": { ...DESCRIBED, label: "Orders", values: null },
        },
      },
    },
    seed: (client) => {
      client.setQueryDefaults(["pages", "header"], { enabled: true });
    },
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  await page.write(
    [
      line({
        block: "0.0",
        part: "tile:0:current",
        answer: answer(100),
      }),
      line({ block: "0.0", part: "tile:0:comparison", answer: answer(80) }),
      line({
        block: HEADER_BLOCK,
        part: partNames.entity,
        answer: {
          ...answer(0),
          columns: [],
          result: {
            fields: ["entity_key", "value_0"],
            records: [["P-1", false]],
          },
        },
      }),
      line({ done: true, queries: 3 }),
    ].join(""),
  );
  await vi.waitFor(() => {
    expect(document.querySelector("[data-loading]")).toBeNull();
    expect(
      [...document.querySelectorAll("[data-kpi-label]")].map(
        (label) => label.textContent,
      ),
    ).toEqual(["Net sales", "Orders"]);
  });
  expect(document.querySelector("[data-tiles-left-out]")).toBeNull();
});

it("draws an alerts block from the read's alerts line, never asking on its own", async () => {
  const page = await openPage({
    blocks: [{ alerts: { rules: ["sales_down"] } }],
    seed: (client) => {
      client.setQueryDefaults(["pages", "alerts"], { enabled: true });
    },
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  expect(
    document.querySelector("[data-block=alerts] [data-loading]"),
  ).not.toBeNull();
  await page.write(
    line({
      block: "0.0",
      part: "alerts",
      alerts: [
        {
          rule: "sales_down",
          severity: "warning",
          when: { change: "-10%", against: "prior_period" },
          format: "#,##0",
          metric: SALES,
          period: { start: "2026-11-16", end: "2026-11-23" },
          groups: [
            {
              by: {},
              value: "900",
              compared: "1000",
              change: -0.1,
              triggered: true,
            },
          ],
        },
      ],
    }) + line({ done: true, queries: 0, timings: [] }),
  );
  await vi.waitFor(() => {
    expect(
      document.querySelector('[data-alert-rule="sales_down"]')?.textContent,
    ).toContain("900");
  });
  // The page's one read, and no GET /api/v1/alerts.
  expect(page.requests.map(({ path }) => path)).toEqual([READ]);
});

it("fails the blocks still waiting with the read's stop, and keeps the blocks that landed", async () => {
  const page = await openPage();
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  await page.write(
    line({ block: "0.0", part: "tile:0:current", answer: answer(1200) }) +
      line({ block: "0.0", part: "tile:0:comparison", answer: answer(1000) }) +
      line({
        error: {
          status: 429,
          code: "demo_busy",
          message: "The demo is busy.",
        },
      }),
  );
  await vi.waitFor(() => {
    expect(notice()?.querySelector("[data-block-unavailable]")).not.toBeNull();
    expect(
      document.querySelector("[data-page-failure]")?.textContent,
    ).toContain("Demo temporarily busy");
  });
  expect(tile()).toBe("1,200");
  expect(page.requests).toHaveLength(1);
});

it("draws a trend's first tab from the read, and reads another tab on its own once opened", async () => {
  const queried: unknown[] = [];
  const page = await openPage({
    at: "/pages/sales/overview?trend.0.0.view=table",
    blocks: [
      {
        trend: {
          metrics: [SALES, ORDERS],
          compare: false,
          annotations: false,
        },
      },
    ],
    query: (body) => {
      queried.push(body);
      return series([["2026-10-01", 77]]);
    },
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  const rows = () =>
    [...document.querySelectorAll("[data-block=trend] tbody tr")].map(
      (row) => row.textContent,
    );
  await page.write(
    line({
      block: "0.0",
      part: "trend:0:current",
      answer: series([
        ["2026-10-01", 1200],
        ["2026-10-02", 1300],
      ]),
    }) + line({ done: true, queries: 1, timings: [] }),
  );
  await vi.waitFor(() => {
    expect(rows().join(" ")).toContain("1,300");
  });
  // The first tab came from the read alone.
  expect(page.requests.map((request) => request.path)).toEqual([READ]);
  const tab = [...document.querySelectorAll("[role=tab]")].find(
    (each) => each.getAttribute("title") === "orders",
  );
  if (!(tab instanceof HTMLElement)) throw new Error("No orders tab");
  act(() => {
    tab.click();
  });
  await vi.waitFor(() => {
    expect(rows().join(" ")).toContain("77");
  });
  // One query of its own for the tab the read did not plan, and no second read.
  expect(page.requests.map((request) => request.path)).toEqual([
    READ,
    "/api/v1/query",
  ]);
  expect(queried).toHaveLength(1);
  expect(queried[0]).toHaveProperty("dataset", "shop");
  expect(JSON.stringify(queried[0])).toContain("value: orders");
});

it("shows a guide block's own refusal on its figures, not a plan mismatch", async () => {
  const mismatch = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  const tree: Tree = {
    bridge: null,
    domains: [
      {
        name: "sales",
        metrics: [
          {
            dataset: "shop",
            name: "net_sales",
            label: "Net sales",
            tier: "north_star",
            tags: ["tier:north_star", "importance:critical"],
            summary: "About net sales",
          },
        ],
      },
    ],
    datasets: [],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc", synced_at: "2026-11-24T00:00:00Z" },
  };
  const page = await openPage({
    blocks: [{ metrics: { area: "sales", show: 10 } }],
    page: {
      areas: [
        {
          name: "sales",
          label: "Sales",
          line: "Orders in",
          question: "What do customers buy?",
          order: 1,
        },
      ],
    },
    seed: (client) => {
      client.setQueryData(treeQuery.queryKey, tree);
    },
  });
  // The catalog refused the block's metric list, so no figure was planned.
  await page.write(
    line({
      block: "0.0",
      part: "figures",
      error: { status: 403, code: "forbidden", message: "Not yours" },
    }),
  );
  await page.write(line({ done: true, queries: 0, timings: [] }));
  await vi.waitFor(() => {
    expect(
      document.querySelector("[data-block=metrics] [data-not-visible]")
        ?.textContent,
    ).toBe("Not visible to you");
  });
  expect(document.body.textContent).not.toContain("Could not load this value");
  expect(
    mismatch.mock.calls.filter((call) => String(call[0]).includes("disagree")),
  ).toEqual([]);
  mismatch.mockRestore();
});

it("draws Present's step from the page's one read, each block by its place in the page", async () => {
  const sections: Page["sections"] = [
    {
      blocks: [
        { kpi_tiles: { metrics: [SALES] } },
        { prose: { text: "Not presented.", exports: ["markdown"] } },
      ],
    },
    {
      blocks: [
        { prose: { text: "Not presented either.", exports: ["markdown"] } },
        { notice: { metric: ORDERS, text: "Orders so far: {value}." } },
      ],
    },
  ];
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const page = await openPage({
    at: "/pages/sales/overview?export=present&step=2",
    page: { exports: ["present", "markdown"], sections },
    seed: (client) => {
      // The export decision has answered; the read is the only data request.
      client.setQueryData(
        presentQuery(
          { ...PAGE, exports: ["present", "markdown"], sections },
          {},
          "light",
        ).queryKey,
        { format: "present", page: PAGE.path },
      );
    },
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  // The second step is the second section; its notice keeps its place, 1.1.
  await page.write(
    line({ block: "0.0", part: "tile:0:current", answer: answer(1200) }) +
      line({ block: "0.0", part: "tile:0:comparison", answer: answer(1000) }) +
      line({ block: "1.1", part: "notice:current", answer: answer(42) }) +
      line({ done: true, queries: 2, timings: [] }),
  );
  await vi.waitFor(() => {
    expect(notice()?.textContent).toBe("Orders so far: 42.");
  });
  expect(tile()).toBeUndefined();
  expect(page.requests).toEqual([
    {
      path: READ,
      body: { inline_complete: true, defer_kpi_comparison_series: true },
    },
  ]);
  vi.unstubAllGlobals();
});

it.each([
  ["failed", 2],
  ["stale", 2],
  ["fresh", 1],
] as const)(
  "reads the page again when Present opens on a %s live read only if it failed or went stale",
  async (state, reads) => {
    const sections: Page["sections"] = [
      { blocks: [{ kpi_tiles: { metrics: [SALES] } }] },
    ];
    const done =
      line({ block: "0.0", part: "tile:0:current", answer: answer(1200) }) +
      line({ block: "0.0", part: "tile:0:comparison", answer: answer(1000) }) +
      line({ done: true, queries: 1, timings: [] });
    const requests: string[] = [];
    served.answer = (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/v1/me/recents")
        return Promise.resolve(new Response(null, { status: 204 }));
      if (path !== READ) throw new Error(`The page asked for ${path}`);
      requests.push(path);
      // The first read stops before its last line when it is to fail.
      const text =
        requests.length === 1 && state === "failed"
          ? line({ block: "0.0", part: "tile:0:current", answer: answer(1) })
          : done;
      return Promise.resolve(
        new Response(text, {
          headers: { "content-type": "application/x-ndjson" },
        }),
      );
    };
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const page: Page = {
      ...PAGE,
      days: OVER,
      exports: ["present"],
      metric_descriptors: {
        viewer: "person:viewer",
        items: { "shop.net_sales": { ...DESCRIBED, label: "Net sales" } },
      },
      sections,
    };
    const { router, client } = await openAt("/pages/sales/overview", (seed) => {
      seed.setQueryData(pageQuery(PAGE.path).queryKey, page);
      for (const name of ["read", "tile"])
        seed.setQueryDefaults(["pages", name], { enabled: true });
      seed.setQueryData(presentQuery(page, {}, "light").queryKey, {
        format: "present",
        page: PAGE.path,
      });
    });
    const read = () =>
      client
        .getQueryCache()
        .findAll({ queryKey: ["pages", "read"] })
        .at(0)?.state;
    await vi.waitFor(() => {
      expect(read()?.fetchStatus).toBe("idle");
    });
    expect(read()?.status).toBe(state === "failed" ? "error" : "success");
    if (state === "stale")
      vi.setSystemTime(new Date(Date.now() + freshWindow() + 1_000));
    await act(async () => {
      await router.navigate({
        to: "/pages/$",
        params: { _splat: PAGE.path },
        search: { export: "present" },
      });
    });
    await vi.waitFor(() => {
      expect(requests).toHaveLength(reads);
      expect(read()?.fetchStatus).toBe("idle");
      expect(tile()).toBe("1,200");
    });
    expect(read()?.status).toBe("success");
    vi.unstubAllGlobals();
  },
);

it("draws a map's first metric from the read, and reads a second picked metric on its own", async () => {
  const stores = (field: string, values: readonly number[]) => ({
    ...answer(0),
    columns: [],
    total_rows: values.length,
    result: {
      fields: ["location_id", "latitude", "longitude", "store_name", field],
      records: values.map((value, index) => [
        `s-${String(index + 1)}`,
        55 + index,
        12 + index,
        `Store ${String(index + 1)}`,
        value,
      ]),
    },
  });
  const queried: unknown[] = [];
  const page = await openPage({
    blocks: [
      {
        map: {
          points: "stores.location_id",
          latitude: "stores.latitude",
          longitude: "stores.longitude",
          label: "stores.store_name",
          metrics: [SALES, ORDERS],
        },
      },
    ],
    query: (body) => {
      queried.push(body);
      return stores("orders", [7, 3]);
    },
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  const points = () =>
    document.querySelector("[data-chart]")?.getAttribute("data-points");
  await page.write(
    line({
      block: "0.0",
      part: "map:0:current",
      answer: stores("net_sales", [900, 450]),
    }) + line({ done: true, queries: 1, timings: [] }),
  );
  await vi.waitFor(() => {
    expect(points()).toBe("Store 1=900|Store 2=450");
  });
  // The first metric came from the read alone.
  expect(page.requests.map((request) => request.path)).toEqual([READ]);
  const choice = [...document.querySelectorAll("[data-map] button")].find(
    (each) => each.textContent === "Orders",
  );
  if (!(choice instanceof HTMLElement)) throw new Error("No Orders choice");
  act(() => {
    choice.click();
  });
  await vi.waitFor(() => {
    expect(points()).toBe("Store 1=7|Store 2=3");
  });
  // One query of its own for the metric the read did not plan, no second read.
  expect(page.requests.map((request) => request.path)).toEqual([
    READ,
    "/api/v1/query",
  ]);
  expect(queried).toHaveLength(1);
  expect(queried[0]).toHaveProperty("dataset", "shop");
  expect(queried[0]).toHaveProperty(
    "aql",
    expect.stringContaining("orders: orders"),
  );
});

it("says on the one tile whose source is behind that it has nothing to compare, not on a latest figure", async () => {
  const page = await openPage({
    blocks: [
      { kpi_tiles: { metrics: [SALES, ORDERS] } },
      { kpi_tiles: { metrics: [ORDERS], period: false } },
    ],
    page: { days: { ...PAGE.days, late: { "shop.orders": "2026-10-31" } } },
  });
  await vi.waitFor(() => {
    expect(page.requests).toHaveLength(1);
  });
  await page.write(
    (
      [
        ["0.0", "tile:0:current", 120],
        ["0.0", "tile:0:whole", 110],
        ["0.0", "tile:0:comparison", 100],
        ["0.0", "tile:1:current", 42],
        ["0.1", "tile:0:current", 900],
      ] as const
    )
      .map(([block, part, value]) =>
        line({ block, part, answer: answer(value) }),
      )
      .join("") + line({ done: true, queries: 3 }),
  );
  await vi.waitFor(() => {
    expect(
      document.querySelectorAll("[data-kpi-tile] [data-kpi-value]"),
    ).toHaveLength(3);
  });
  expect(
    [...document.querySelectorAll("[data-kpi-tile]")].map(
      (tile) => tile.querySelector("[data-kpi-nothing]")?.textContent ?? null,
    ),
  ).toEqual([null, "No complete day to compare yet", null]);
});

it("says under the title that a period has no complete day yet, only while it compares", async () => {
  const said = () => document.querySelector("[data-nothing-yet]")?.textContent;
  const days = { days: PAGE.days };
  await openPage({ at: "/pages/sales/overview?period=today", page: days });
  expect(said()).toBe("No complete day to compare yet");
  close();
  await openPage({
    at: "/pages/sales/overview?period=today&compare=none",
    page: days,
  });
  expect(said()).toBeUndefined();
  close();
  await openPage({ page: days });
  expect(said()).toBeUndefined();
});

it("says why Month to date is the month before at every width, on a page with no period chip", async () => {
  await openPage({
    page: {
      days: { today: "2027-01-01", through: "2026-12-31" },
      filters: ["compare", "country"],
    },
  });
  const said = document.querySelector("[data-nothing-yet]");
  expect(said?.textContent).toBe(
    "January has no complete day yet, so this is December.",
  );
  expect(said?.classList).not.toContain("xl:hidden");
});

it("says under the title why Month to date is the month before, whatever the page compares with, and in its files", async () => {
  const said = () => document.querySelector("[data-nothing-yet]");
  const words = () =>
    document.querySelector("[data-export-filters]")?.textContent;
  const why = "January has no complete day yet, so this is December.";
  const days = { days: { today: "2027-01-01", through: "2026-12-31" } };
  for (const compare of ["prior_period", "prior_year", "none"]) {
    await openPage({
      at: `/pages/sales/overview?period=month_to_date&compare=${compare}`,
      page: days,
    });
    expect(said()?.textContent).toBe(why);
    // Only where the chips have no room for their dates, and in no project's look.
    expect(said()?.classList).toContain("xl:hidden");
    expect(said()?.hasAttribute("data-mb-sealed")).toBe(true);
    expect(words()).toMatch(
      /^Month to date: 1\D+31 Dec 2026; January has no complete day yet, so this is December; /u,
    );
    close();
  }
  // Loads so late that December has no complete day either.
  await openPage({
    at: "/pages/sales/overview?period=month_to_date",
    page: { days: { today: "2027-01-01", through: "2026-11-30" } },
  });
  expect(said()?.textContent).toBe(`${why} No complete day to compare yet.`);
  close();
  // The day after, it is January.
  await openPage({
    at: "/pages/sales/overview?period=month_to_date",
    page: { days: { today: "2027-01-02", through: "2027-01-01" } },
  });
  expect(said()).toBeNull();
  expect(words()).not.toContain("no complete day");
});

it("asks the page and its read again once where they end on different days", async () => {
  const client = new QueryClient();
  const options = pageReadQuery("sales/overview", {}, null, "person:p-1");
  const read = (through: string): PageReadSnapshot => ({
    generation: 1,
    phase: "done",
    parts: new Map(),
    stop: null,
    queries: 1,
    days: { today: "2026-11-24", through },
  });
  const page = {
    ...PAGE,
    days: { today: "2026-11-24", through: "2026-11-23" },
  };
  client.setQueryData(options.queryKey, read("2026-11-23"));
  const asked = vi
    .spyOn(client, "invalidateQueries")
    .mockResolvedValue(undefined);
  function Held({ turn }: { turn: number }) {
    useSameDays(options, page, "sales/overview");
    return <i>{turn}</i>;
  }
  const root = createRoot(document.createElement("div"));
  const draw = (turn: number) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Held turn={turn} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
  await draw(1);
  expect(asked).not.toHaveBeenCalled();
  // A night load ended between the two.
  await act(async () => {
    client.setQueryData(options.queryKey, read("2026-11-24"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await draw(2);
  expect(asked.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
    pageQuery("sales/overview").queryKey,
    options.queryKey,
  ]);
  act(() => {
    root.unmount();
  });
  client.clear();
});

it("says that a figure misses something, and not what, where the reader sees the field masked", () => {
  const figure = { block: "0.0", dataset: "sales", metric: "orders" };
  const filter = { ...figure, kind: "filter" } as const;
  const rows = { ...figure, kind: "rows" } as const;
  expect(reachReasons([filter, rows])).toEqual([
    "Not filtered by one of the page's filters.",
    "The same total in every row.",
  ]);
  expect(reachLine("Orders", [filter, rows])).toBe(
    "Orders is not filtered by one of the page's filters. Orders shows the same total in every row.",
  );
  // Beside one with a name.
  expect(
    reachReasons([{ ...filter, field: "a.market", filter: "market" }, filter]),
  ).toEqual(["Not filtered by Market.", "Not filtered by another filter."]);
});
