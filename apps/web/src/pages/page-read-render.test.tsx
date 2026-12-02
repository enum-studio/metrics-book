import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "./data";
import { close, openAt, PAGE } from "./test-open";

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

/**
 * Opens a page of a tile block above a notice block. Its read answers from a
 * body the test writes to; any other data request fails the test.
 */
async function openPage() {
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
    requests.push({ path, body: await request.json() });
    if (path !== READ) throw new Error(`The page asked for ${path}`);
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson" },
    });
  };
  const page: Page = {
    ...PAGE,
    metric_descriptors: {
      viewer: "person:viewer",
      items: {
        "shop.net_sales": { ...DESCRIBED, label: "Net sales" },
        "shop.orders": { ...DESCRIBED, label: "Orders" },
      },
    },
    sections: [
      {
        blocks: [
          { kpi_tiles: { metrics: [SALES] } },
          { notice: { metric: ORDERS, text: "Orders so far: {value}." } },
        ],
      },
    ],
  };
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
    // The page's read and the blocks' own queries run; the rest is seeded.
    for (const name of ["read", "tile", "notice"])
      client.setQueryDefaults(["pages", name], { enabled: true });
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
  expect(page.requests).toEqual([{ path: READ, body: {} }]);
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
    expect(notice()?.querySelector("[role=alert]")?.textContent).toContain(
      "Demo temporarily busy",
    );
  });
  expect(tile()).toBe("1,200");
  expect(page.requests).toHaveLength(1);
});
