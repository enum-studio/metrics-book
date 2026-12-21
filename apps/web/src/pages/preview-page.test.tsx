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
import { PagePreview } from "./preview-page";
import { previewRoot } from "./preview-root";
import { PAGE } from "./test-open";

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

it("draws a block's picture alone with its title and the words of the page's filters and period, and no margin", async () => {
  served.answer = (request) => {
    const path = new URL(request.url).pathname;
    if (path !== READ) throw new Error(`The preview asked for ${path}`);
    return Promise.resolve(
      new Response(
        line({ block: "0.1", part: "tile:0:current", answer: answer(1200) }) +
          line({
            block: "0.1",
            part: "tile:0:comparison",
            answer: answer(1000),
          }) +
          line({ done: true, queries: 1, timings: [] }),
        { headers: { "content-type": "application/x-ndjson" } },
      ),
    );
  };
  const page: Page = {
    ...PAGE,
    exports: ["png"],
    reference_date: "2026-11-24",
    metric_descriptors: {
      viewer: "person:viewer",
      items: { "shop.net_sales": { ...DESCRIBED, label: "Net sales" } },
    },
    sections: [
      {
        title: "Headline",
        blocks: [
          { prose: { text: "Not in the picture." } },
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
  client.setQueryData(
    [...metricQuery("shop.net_sales").queryKey, "preview:person"],
    { ...DESCRIBED, name: "shop.net_sales", label: "Net sales" },
  );
  const preview = previewRoot(client, () => (
    <PagePreview
      client={client}
      parameters={{
        path: PAGE.path,
        theme: "dark",
        filters: { period: "month_to_date" },
        exportFormat: "png",
        block: "0.1",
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
  // The block alone, and its header inside the element the renderer takes.
  expect(document.body.textContent).not.toContain("Not in the picture.");
  const block = document.querySelector('[data-block-id="0.1"]');
  const header = block?.querySelector("[data-picture-header]");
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
  // The sheet adds no margin: the block's own is in its element (print.css).
  expect(document.querySelector("main")?.classList).not.toContain("p-6");
  // The block's download control is drawn, and marked screen-only.
  const controls = [...(block?.querySelectorAll("[data-download]") ?? [])];
  expect(controls.length).toBeGreaterThan(0);
  for (const control of controls)
    expect(control.hasAttribute("data-screen-only")).toBe(true);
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
