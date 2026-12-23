import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { treeQuery } from "../api/catalog";
import { metricQuery } from "../catalog/values/queries";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { pageQuery, type Page } from "./data";
import type { FilterSearch } from "./filters";
import { PagePreview } from "./preview-page";
import { previewRoot } from "./preview-root";
import { OVER, PAGE } from "./test-open";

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
// jsdom draws no fonts; the settled marker is tested in settled.test.ts.
vi.mock("./settled", () => ({ watchPageSettled: () => () => undefined }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  served.answer = undefined;
});

const SALES = { dataset: "shop", metric: "net_sales" };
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
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
/** The renderer's read keeps the page's separators literal, as its credential checks them. */
const READ = "/api/v1/pages/sales/overview/read";

it("reads an export's page in one read and runs no block query of its own", async () => {
  const requests: { method: string; path: string; body: unknown }[] = [];
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    requests.push({
      method: request.method,
      path,
      body: request.method === "POST" ? await request.json() : null,
    });
    if (path !== READ) throw new Error(`The preview asked for ${path}`);
    return new Response(
      // The tile keeps its place in the page's file, 0.1, though the PDF
      // leaves out the block before it, as the server's plan names it.
      line({ block: "0.1", part: "tile:0:current", answer: answer(1200) }) +
        line({
          block: "0.1",
          part: "tile:0:comparison",
          answer: answer(1000),
        }) +
        line({ done: true, queries: 1, timings: [] }),
      { headers: { "content-type": "application/x-ndjson" } },
    );
  };
  const page: Page = {
    ...PAGE,
    days: OVER,
    exports: ["pdf"],
    reference_date: "2026-11-24",
    metric_descriptors: {
      viewer: "person:viewer",
      items: { "shop.net_sales": { ...DESCRIBED, label: "Net sales" } },
    },
    sections: [
      {
        blocks: [
          { prose: { text: "Markdown only.", exports: ["markdown"] } },
          { kpi_tiles: { metrics: [SALES] } },
        ],
      },
    ],
  };
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(pageQuery(PAGE.path, "renderer").queryKey, page);
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains: [],
    datasets: [],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
  });
  // The renderer reads the tile's metric itself; that is metadata, no data.
  client.setQueryData(
    [...metricQuery("shop.net_sales").queryKey, "preview:person"],
    { ...DESCRIBED, name: "shop.net_sales", label: "Net sales" },
  );
  const preview = previewRoot(client, () => (
    <PagePreview
      client={client}
      parameters={{
        path: PAGE.path,
        theme: "light",
        filters: { period: "month_to_date" },
        exportFormat: "pdf",
      }}
    />
  ));
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(preview.element);
    await preview.router.load();
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-kpi-value]")?.textContent).toBe(
      "1,200",
    );
  });
  // The root resets the section count, so exported sections number 01..N.
  expect(document.querySelector("main")?.classList).toContain("preview-sheet");
  // One read with the export's filters, and no block's own query.
  expect(requests).toEqual([
    {
      method: "POST",
      path: READ,
      body: { filters: { period: "month_to_date" } },
    },
  ]);
});

/** Draws one block's picture as the renderer does, from the lines its read answers. */
async function draw(
  sections: Page["sections"],
  parameters: { block: string; width?: number; filters?: FilterSearch },
  lines: string,
  /** What a query of a block's own is answered; without it, no block may ask one. */
  own?: (aql: string) => object,
  /** What the page holds beyond its sections. */
  more: Partial<Page> = {},
  /** What the read's last line holds beyond its count. */
  last: object = {},
) {
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    if (own !== undefined && path === "/api/v1/query") {
      const { aql } = (await request.json()) as { aql: string };
      return Response.json({ masked_fields: [], ...own(aql) });
    }
    if (path !== READ) throw new Error(`The preview asked for ${path}`);
    return new Response(
      lines + line({ done: true, queries: 1, timings: [], ...last }),
      { headers: { "content-type": "application/x-ndjson" } },
    );
  };
  const items = {
    "shop.net_sales": { ...DESCRIBED, label: "Net sales" },
    "shop.orders": { ...DESCRIBED, label: "Orders" },
  };
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(pageQuery(PAGE.path, "renderer").queryKey, {
    ...PAGE,
    days: OVER,
    ...more,
    exports: ["png"],
    reference_date: "2026-11-24",
    metric_descriptors: { viewer: "person:viewer", items },
    sections,
  });
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains: [],
    datasets: [],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
  });
  for (const [name, described] of Object.entries(items))
    client.setQueryData([...metricQuery(name).queryKey, "preview:person"], {
      ...described,
      name,
    });
  const preview = previewRoot(client, () => (
    <PagePreview
      client={client}
      parameters={{
        path: PAGE.path,
        theme: "dark",
        exportFormat: "png",
        width: 560,
        ...parameters,
        filters: { period: "month_to_date", ...parameters.filters },
      }}
    />
  ));
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(preview.element);
    await preview.router.load();
  });
}

it("draws a block's picture alone in its frame, with its title and the words of the page's filters and period", async () => {
  await draw(
    [
      {
        title: "Headline",
        blocks: [
          { prose: { text: "Not in the picture." } },
          { kpi_tiles: { metrics: [SALES] } },
        ],
      },
    ],
    { block: "0.1", width: 343 },
    line({ block: "0.1", part: "tile:0:current", answer: answer(1200) }) +
      line({ block: "0.1", part: "tile:0:comparison", answer: answer(1000) }),
  );
  await vi.waitFor(() => {
    expect(document.querySelector("[data-kpi-value]")?.textContent).toBe(
      "1,200",
    );
  });
  // The block alone, and its header beside it in the element the renderer takes.
  expect(document.body.textContent).not.toContain("Not in the picture.");
  const frames = document.querySelectorAll<HTMLElement>("[data-picture-frame]");
  expect(frames).toHaveLength(1);
  const [frame] = frames;
  const block = frame?.querySelector('[data-block-id="0.1"]');
  const header = frame?.querySelector("[data-picture-header]");
  expect(block?.contains(header ?? null)).toBe(false);
  // The block at the reader's width, with the margin round it.
  expect(frame?.style.width).toBe("391px");
  // The block has no title of its own, so its section's names it.
  expect(header?.textContent).toContain("Headline");
  // The dates as the filter bar writes them, each kept whole on one line.
  const words = header?.textContent ?? "";
  expect(words).toMatch(/1\s–\s24 Nov 2026/u);
  expect(words).toMatch(/Prior period: 1\s–\s24 Oct 2026/u);
  // A short phrase, such as a period, is a span that does not wrap.
  const spans = [...(header?.querySelectorAll("p span") ?? [])];
  expect(spans.length).toBeGreaterThan(0);
  for (const span of spans)
    expect(span.classList).toContain("whitespace-nowrap");
  // The sheet adds no margin: the frame's is the picture's (print.css).
  expect(document.querySelector("main")?.classList).not.toContain("p-6");
});

it("writes under a file's block what its figure does not follow, where nobody can open a mark", async () => {
  await draw(
    [{ blocks: [{ kpi_tiles: { metrics: [SALES] } }] }],
    { block: "0.0" },
    line({ block: "0.0", part: "tile:0:current", answer: answer(1200) }) +
      line({ block: "0.0", part: "tile:0:comparison", answer: answer(1000) }),
    undefined,
    {},
    {
      unapplied: [
        {
          block: "0.0",
          ...SALES,
          field: "partners.country",
          kind: "filter",
          filter: "country",
        },
      ],
    },
  );
  await vi.waitFor(() => {
    expect(
      document.querySelector('[data-block-id="0.0"] [data-reach-note]')
        ?.textContent,
    ).toBe("Net sales is not filtered by Country.");
  });
  // Read on the file itself, not only once it is printed.
  expect(document.querySelector("[data-reach-note]")?.classList).not.toContain(
    "print-only",
  );
  expect(document.querySelector("[data-reach]")).toBeNull();
});

it("names the entity of an entity page's picture as its title does, from the page's one read", async () => {
  const named = {
    ...answer(0),
    columns: [
      {
        name: "entity_key",
        adhoc: true,
        fieldName: "entity_key",
        isMeasure: false,
        label: "Partner",
      },
      {
        name: "entity_name",
        adhoc: true,
        fieldName: "entity_name",
        isMeasure: false,
        label: "Name",
      },
    ],
    result: {
      fields: ["entity_key", "entity_name"],
      records: [["P-1", "Acme Ltd"]],
    },
  };
  await draw(
    [{ title: "Headline", blocks: [{ kpi_tiles: { metrics: [SALES] } }] }],
    { block: "0.0", width: 343 },
    line({ block: "header", part: "entity", answer: named }) +
      line({ block: "0.0", part: "tile:0:current", answer: answer(1200) }) +
      line({ block: "0.0", part: "tile:0:comparison", answer: answer(1000) }),
    undefined,
    {
      parameter: {
        name: "partner",
        dimension: "shop.partner",
        value: "P-1",
        choices: { dataset: "shop", label: "shop.partner_name" },
      },
    },
  );
  await vi.waitFor(() => {
    expect(document.querySelector("[data-picture-entity]")?.textContent).toBe(
      "Partner: Acme Ltd",
    );
  });
});

it("draws a picture as wide as the columns a reader would scroll to", async () => {
  let resized: () => void = () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = "[data-kpi-value] { overflow-x: auto }";
  const wide = vi
    .spyOn(Element.prototype, "scrollWidth", "get")
    .mockReturnValue(543);
  const seen = vi
    .spyOn(Element.prototype, "clientWidth", "get")
    .mockReturnValue(343);
  try {
    await draw(
      [{ blocks: [{ kpi_tiles: { metrics: [SALES] } }] }],
      { block: "0.0", width: 343 },
      line({ block: "0.0", part: "tile:0:current", answer: answer(1200) }) +
        line({ block: "0.0", part: "tile:0:comparison", answer: answer(1000) }),
    );
    await vi.waitFor(() => {
      expect(document.querySelector("[data-kpi-value]")).not.toBeNull();
    });
    const frame = () =>
      document.querySelector<HTMLElement>("[data-picture-frame]")?.style.width;
    act(resized);
    expect(frame()).toBe("591px");
    // What does not follow the frame widens it once, not without end.
    act(resized);
    expect(frame()).toBe("591px");
  } finally {
    wide.mockRestore();
    seen.mockRestore();
    style.remove();
    vi.unstubAllGlobals();
  }
});

const ORDERS = { dataset: "shop", metric: "orders" };

it("draws tiles' picture as one row of the kit, in one frame under its section's title", async () => {
  await draw(
    [
      {
        title: "Headline",
        blocks: [{ kpi_tiles: { metrics: [SALES, ORDERS, SALES] } }],
      },
    ],
    { block: "0.0", width: 900 },
    [0, 1, 2]
      .map(
        (tile) =>
          line({
            block: "0.0",
            part: `tile:${String(tile)}:current`,
            answer: answer(1200),
          }) +
          line({
            block: "0.0",
            part: `tile:${String(tile)}:comparison`,
            answer: answer(1000),
          }),
      )
      .join(""),
  );
  await vi.waitFor(() => {
    expect(document.querySelectorAll("[data-kpi-value]")).toHaveLength(3);
  });
  expect(document.querySelectorAll("[data-picture-frame]")).toHaveLength(1);
  // Three tiles lead with a full one by the kit's rule, which counts the
  // row's own tiles; no picture has the dashboard's grid.
  expect(
    document.querySelectorAll("[data-picture-frame] .mb-kpi-row > .mb-kpi"),
  ).toHaveLength(3);
  expect(document.querySelector(".dashboard-metrics")).toBeNull();
  expect(
    document.querySelector("[data-picture-header]")?.textContent,
  ).toContain("Headline");
});

it("draws a trend's picture with the metric and the table its reader chose", async () => {
  const points = (value: number) => ({
    ...answer(value),
    result: {
      fields: ["bucket", "value"],
      records: [["2026-11-01", value]],
    },
  });
  await draw(
    [
      {
        blocks: [
          {
            trend: {
              metrics: [SALES, ORDERS],
              grain: "month",
              annotations: false,
            },
          },
        ],
      },
    ],
    {
      block: "0.0",
      filters: {
        "trend.0.0.metric": "shop.orders",
        "trend.0.0.view": ["table"],
      },
    },
    // The page read answers a trend's first metric alone.
    line({ block: "0.0", part: "trend:0:current", answer: points(111) }) +
      line({ block: "0.0", part: "trend:0:comparison", answer: points(1) }),
    (aql) => {
      expect(aql).toContain("orders");
      return points(222);
    },
  );
  await vi.waitFor(() => {
    expect(document.querySelector("table")?.textContent).toContain("222");
  });
  expect(document.body.textContent).not.toContain("111");
  // The metric's buttons are not in the picture: its name is.
  expect(document.querySelector("[data-picture-choice]")?.textContent).toBe(
    "Orders",
  );
});

it("draws a table's picture in its reader's order and search", async () => {
  await draw(
    [
      {
        blocks: [
          {
            table: {
              rows: "shop.city",
              dataset: "shop",
              columns: [SALES],
              search: true,
            },
          },
        ],
      },
    ],
    {
      block: "0.0",
      filters: {
        "table.0.0.sort": "net_sales",
        "table.0.0.direction": "asc",
        "table.0.0.search": "o",
      },
    },
    line({
      block: "0.0",
      part: "table",
      answer: {
        ...answer(0),
        columns: ["city", "net_sales"].map((name) => ({
          name,
          semantic_type: null,
        })),
        result: {
          fields: ["city", "net_sales"],
          records: [
            ["Oslo", 300],
            ["Rome", 100],
            ["Berlin", 900],
            ["Porto", 200],
          ],
        },
        table_layout: {
          dataset: "shop",
          key: "shop.city",
          fields: [
            { name: "shop.city", alias: "city" },
            { name: "net_sales", alias: "net_sales" },
          ],
        },
        total_rows: 4,
      },
    }),
  );
  const cities = () =>
    [...document.querySelectorAll("tbody tr")].map(
      (row) => /Oslo|Rome|Berlin|Porto/u.exec(row.textContent)?.[0],
    );
  await vi.waitFor(() => {
    expect(cities()).toEqual(["Rome", "Porto", "Oslo"]);
  });
});

it("prints a statement page from the same single read: print mode asks the API for nothing more", async () => {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const entity = {
    ...answer(0),
    columns: [
      {
        name: "entity_name",
        adhoc: true,
        fieldName: "entity_name",
        isMeasure: false,
        label: "Name",
      },
      {
        name: "fact_0",
        adhoc: true,
        fieldName: "fact_0",
        isMeasure: false,
        label: "Country",
      },
    ],
    result: {
      fields: ["entity_name", "fact_0"],
      records: [["Acme Ltd", "Denmark"]],
    },
  };
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    requests.push({
      method: request.method,
      path,
      body: request.method === "POST" ? await request.json() : null,
    });
    if (path !== READ) throw new Error(`The preview asked for ${path}`);
    return new Response(
      line({ block: "0.0", part: "statement", answer: entity }) +
        line({ done: true, queries: 1, timings: [] }),
      { headers: { "content-type": "application/x-ndjson" } },
    );
  };
  const page: Page = {
    ...PAGE,
    exports: ["pdf"],
    reference_date: "2026-11-24",
    parameter: { name: "partner", dimension: "shop.partner", value: "P-1" },
    metric_descriptors: { viewer: "person:viewer", items: {} },
    sections: [
      {
        blocks: [
          {
            statement: {
              label: "shop.partner_name",
              dataset: "shop",
              facts: ["shop.country"],
            },
          },
        ],
      },
    ],
  };
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(pageQuery(PAGE.path, "renderer").queryKey, page);
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      statement_footer: "Confidential.",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains: [],
    datasets: [],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
  });
  const preview = previewRoot(client, () => (
    <PagePreview
      client={client}
      parameters={{
        path: PAGE.path,
        theme: "light",
        filters: { period: "month_to_date" },
        exportFormat: "pdf",
      }}
    />
  ));
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(preview.element);
    await preview.router.load();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Acme Ltd");
  });
  // Print mode drew the document and the page asked for exactly its one read.
  expect(document.querySelector("[data-print]")).not.toBeNull();
  expect(document.body.textContent).toContain("Denmark");
  expect(requests).toEqual([
    {
      method: "POST",
      path: READ,
      body: { filters: { period: "month_to_date" } },
    },
  ]);
});
