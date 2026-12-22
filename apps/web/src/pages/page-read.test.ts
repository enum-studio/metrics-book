import { materializePageCsv, pageCsv } from "./page-csv";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { partNames } from "@metrics-book/charts/page-queries";
import { customDataQuery } from "./blocks/custom/data";
import { pivotPartQuery } from "./blocks/pivot/data";
import { pageFilters } from "./filters";
import {
  lineSplitter,
  pageAlerts,
  pagePart,
  pageReadQuery,
  parseLine,
  partKey,
  partSource,
  type BlockRead,
} from "./page-read";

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
  served.answer = undefined;
});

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

/** A read's body the test writes to, line by line or in any chunks. */
function streamed() {
  const encoder = new TextEncoder();
  let control!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      control = controller;
    },
  });
  return {
    body,
    write(text: string) {
      control.enqueue(encoder.encode(text));
    },
    bytes(chunk: Uint8Array) {
      control.enqueue(chunk);
    },
    close() {
      control.close();
    },
  };
}

/** Serves each read from its own stream and records what was asked. */
function serveReads() {
  const reads: {
    body: unknown;
    signal: AbortSignal;
    stream: ReturnType<typeof streamed>;
  }[] = [];
  served.answer = async (request) => {
    const stream = streamed();
    reads.push({ body: await request.json(), signal: request.signal, stream });
    return new Response(stream.body, {
      headers: { "content-type": "application/x-ndjson" },
    });
  };
  return reads;
}

/** Who reads, in every read below unless a test says otherwise. */
const VIEWER = "person:a";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The read the page started as its `index`th, once its request arrives. */
async function started(reads: ReturnType<typeof serveReads>, index: number) {
  await vi.waitFor(() => {
    expect(reads.length).toBeGreaterThan(index);
  });
  const read = reads[index];
  if (read === undefined) throw new Error("No read started");
  return read.stream;
}

it("holds a line split across chunks until its end arrives", () => {
  const lines = lineSplitter();
  expect(lines.push('{"block":"0.0",')).toEqual([]);
  expect(lines.push('"part":"notice:current"}\n{"done"')).toEqual([
    '{"block":"0.0","part":"notice:current"}',
  ]);
  expect(lines.push(":true}\n\n")).toEqual(['{"done":true}']);
  expect(lines.push('{"a":1}')).toEqual([]);
  expect(lines.end()).toEqual(['{"a":1}']);
  expect(lines.end()).toEqual([]);
});

it("reads a character whose bytes are split across chunks", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const result = client.query(
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const stream = await started(reads, 0);
  const bytes = new TextEncoder().encode(
    line({
      block: "0.0",
      part: "notice:current",
      error: { status: 400, code: "invalid_query", message: "Café refused" },
    }) + line({ done: true, queries: 1, timings: [] }),
  );
  // "é" is two bytes: the first ends one chunk, the second starts the next.
  const at = bytes.indexOf(0xc3) + 1;
  stream.bytes(bytes.slice(0, at));
  await flush();
  stream.bytes(bytes.slice(at));
  stream.close();
  const snapshot = await result;
  const landed = snapshot.parts.get(partKey("0.0", "notice:current"));
  expect(landed?.status === "error" && landed.error.message).toBe(
    "Café refused",
  );
});

it("parses an answer, a refusal, a stop line and the done line", () => {
  expect(
    parseLine(
      JSON.stringify({ block: "0.1", part: "table", answer: answer(3) }),
    ),
  ).toEqual({
    kind: "answer",
    block: "0.1",
    part: "table",
    answer: answer(3),
  });
  const refused = parseLine(
    JSON.stringify({
      block: "0.1",
      part: "tile:0:current",
      error: {
        status: 403,
        code: "forbidden",
        message: "Not yours",
        rule: "A rule",
      },
    }),
  );
  expect(refused.kind).toBe("refused");
  if (refused.kind !== "refused") throw new Error("Not a refusal");
  expect(refused.error).toBeInstanceOf(ApiError);
  expect([
    refused.error.status,
    refused.error.kind,
    refused.error.message,
  ]).toEqual([403, "forbidden", "Not yours"]);
  expect(refused.error.detail?.rule).toBe("A rule");
  const stop = parseLine(
    JSON.stringify({
      error: { status: 429, code: "demo_busy", message: "Busy" },
    }),
  );
  expect(stop.kind).toBe("stop");
  expect(
    parseLine(JSON.stringify({ done: true, queries: 4, timings: [] })),
  ).toEqual({
    kind: "done",
    queries: 4,
  });
  expect(() => parseLine("{not json")).toThrow(ApiError);
  expect(() => parseLine(JSON.stringify({ block: "0.1", part: "x" }))).toThrow(
    ApiError,
  );
  // An alerts line whose alerts are not alerts is unreadable, not a pass.
  expect(() =>
    parseLine(
      JSON.stringify({ block: "0.1", part: "alerts", alerts: [{ rule: 1 }] }),
    ),
  ).toThrow(ApiError);
});

it("reads what the figures do not follow from the done line, without an entry it cannot read", () => {
  const figure = {
    block: "1.0",
    dataset: "sales",
    metric: "partners",
    field: "markets.market",
  };
  const done = (unapplied?: unknown) =>
    parseLine(JSON.stringify({ done: true, queries: 1, unapplied }));
  // A reader who sees the fields masked is told no field and no filter.
  const masked = { block: "1.0", dataset: "sales", metric: "partners" };
  expect(
    done([
      { ...figure, kind: "filter", filter: "market" },
      { ...figure, kind: "period", filter: "period" },
      { ...figure, kind: "rows" },
      { ...masked, kind: "filter" },
      { ...masked, kind: "rows" },
      // A kind this page does not know, no metric, no entry.
      { ...figure, kind: "currency" },
      { ...figure, kind: "rows", metric: 1 },
      "market",
    ]),
  ).toEqual({
    kind: "done",
    queries: 1,
    unapplied: [
      { ...figure, kind: "filter", filter: "market" },
      { ...figure, kind: "period" },
      { ...figure, kind: "rows" },
      { ...masked, kind: "filter" },
      { ...masked, kind: "rows" },
    ],
  });
  // An older api sends none, and a list in another shape is none.
  for (const none of [undefined, [], {}, "market", [null]])
    expect(done(none)).toEqual({ kind: "done", queries: 1 });
});

it("starts a new read of the page without what the last one's figures did not follow", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const observer = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const unsubscribe = observer.subscribe(() => undefined);
  const entry = {
    block: "0.0",
    dataset: "sales",
    metric: "partners",
    field: "markets.market",
    kind: "filter",
    filter: "market",
  };
  const first = await started(reads, 0);
  first.write(line({ done: true, queries: 1, unapplied: [entry] }));
  first.close();
  await vi.waitFor(() => {
    expect(client.getQueryData(KEY)?.phase).toBe("done");
  });
  expect(client.getQueryData(KEY)?.unapplied).toEqual([entry]);
  await vi.waitFor(() => {
    expect(client.isFetching()).toBe(0);
  });
  void observer.refetch();
  const second = await started(reads, 1);
  expect(client.getQueryData(KEY)?.phase).toBe("reading");
  expect(client.getQueryData(KEY)?.unapplied).toBeUndefined();
  second.write(line({ done: true, queries: 1 }));
  second.close();
  await vi.waitFor(() => {
    expect(client.getQueryData(KEY)?.phase).toBe("done");
  });
  expect(client.getQueryData(KEY)?.unapplied).toBeUndefined();
  unsubscribe();
});

const ALERT = {
  rule: "sales_down",
  severity: "warning",
  when: { change: "-10%", against: "prior_period" },
  format: null,
  metric: { metric: "net_sales", dataset: "shop" },
  period: { start: "2026-11-16", end: "2026-11-23" },
  groups: [
    { by: {}, value: "900", compared: "1000", change: -0.1, triggered: true },
  ],
};

const KEY = pageReadQuery("sales/overview", {}, null, VIEWER).queryKey;

/** A block's place in the read the client holds under `key`. */
function blockIn(
  client: QueryClient,
  block: string,
  key: typeof KEY = KEY,
): BlockRead {
  const generation = client.getQueryData(key)?.generation;
  if (generation === undefined) throw new Error("The read has not started");
  return { read: { key, generation }, block };
}

const settled = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

it("downloads a complete inline table through a fresh governed read of just that block", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const options = pageReadQuery(
    "sales/overview",
    { period: "last_7_days" },
    null,
    VIEWER,
  );
  const observer = new QueryObserver(client, options);
  const stop = observer.subscribe(() => undefined);
  const stream = await started(reads, 0);
  const reply = (v: number, stored: boolean) => ({
    block: "0.1",
    part: "table",
    answer: {
      ...answer(v),
      result_id: stored ? "durable" : null,
      request_id: "query-1",
    },
  });
  const done = line({ done: true, queries: 1 });
  stream.write(line(reply(7, false)) + done);
  stream.close();
  await vi.waitFor(() => {
    expect(client.getQueryData(options.queryKey)?.phase).toBe("done");
  });
  const source = {
    read: { key: options.queryKey, generation: 1 },
    block: "0.1",
    name: "table",
  };
  const entry = client.getQueryData(options.queryKey)?.parts.get("0.1 table");
  if (entry?.status !== "answer") throw new Error("Missing inline answer");
  const csv = pageCsv(entry.answer, source, "table");
  if (typeof csv === "string") throw new Error("Unexpected stored link");
  expect(reads).toHaveLength(1);
  for (const [i, value] of [7, 8].entries()) {
    const download = settled(
      materializePageCsv(client, csv, new AbortController().signal),
    );
    const exportStream = await started(reads, i + 1);
    expect(reads[i + 1]?.body).toEqual({
      filters: { period: "last_7_days" },
      blocks: ["0.1"],
    });
    exportStream.write(line(reply(value, true)) + done);
    exportStream.close();
    if (value === 7)
      expect(await download).toEqual({
        value: "/api/v1/query-results/durable.csv",
      });
    else {
      const result = await download;
      expect(
        "error" in result &&
          result.error instanceof Error &&
          result.error.message,
      ).toContain("figures have changed");
    }
  }
  expect(() =>
    parseLine(
      line({
        ...reply(7, false),
        answer: { ...reply(7, false).answer, next_cursor: "more" },
      }),
    ),
  ).toThrow();
  stop();
  client.clear();
});

it("keeps each part as it lands: an answer resolves its block, a refusal fails it, the rest wait", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const observer = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const unsubscribe = observer.subscribe(() => undefined);
  const stream = await started(reads, 0);
  const signal = new AbortController().signal;
  const tile = settled(
    pagePart(client, blockIn(client, "0.0"), "tile:0:current", signal),
  );
  const notice = settled(
    pagePart(client, blockIn(client, "0.1"), "notice:current", signal),
  );
  let table: unknown = "waiting";
  void pagePart(client, blockIn(client, "1.0"), "table", signal).then(
    (value) => {
      table = value;
    },
  );
  stream.write(
    line({ block: "0.0", part: "tile:0:current", answer: answer(7) }),
  );
  expect(await tile).toEqual({ value: answer(7) });
  stream.write(
    line({
      block: "0.1",
      part: "notice:current",
      error: { status: 403, code: "forbidden", message: "Not yours" },
    }),
  );
  const refused = await notice;
  expect("error" in refused && refused.error).toBeInstanceOf(ApiError);
  expect(table).toBe("waiting");
  expect(client.getQueryData(KEY)?.phase).toBe("reading");
  stream.write(line({ block: "1.0", part: "table", answer: answer(9) }));
  stream.write(line({ done: true, queries: 2, timings: [] }));
  stream.close();
  await vi.waitFor(() => {
    expect(client.getQueryData(KEY)?.phase).toBe("done");
  });
  expect(table).toEqual(answer(9));
  expect(client.getQueryData(KEY)?.queries).toBe(2);
  // A part the plan never sent is a bug the block shows, never a quiet wait.
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const missing = await settled(
    pagePart(client, blockIn(client, "2.0"), "notice:current", signal),
  );
  expect("error" in missing && String(missing.error)).toContain(
    "no part notice:current",
  );
  error.mockRestore();
  unsubscribe();
});

it("gives an alerts block its line, and fails it with the line's refusal", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const observer = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const unsubscribe = observer.subscribe(() => undefined);
  const stream = await started(reads, 0);
  const signal = new AbortController().signal;
  const alerts = settled(pageAlerts(client, blockIn(client, "0.2"), signal));
  const refused = settled(pageAlerts(client, blockIn(client, "0.3"), signal));
  stream.write(line({ block: "0.2", part: "alerts", alerts: [ALERT] }));
  expect(await alerts).toEqual({ value: [ALERT] });
  stream.write(
    line({
      block: "0.3",
      part: "alerts",
      error: { status: 409, code: "values_unavailable", message: "No range" },
    }),
  );
  const refusal = await refused;
  expect("error" in refusal && refusal.error).toBeInstanceOf(ApiError);
  // Read as a query's answer, an alerts line is a mismatch the block shows.
  const mismatch = await settled(
    pagePart(client, blockIn(client, "0.2"), "alerts", signal),
  );
  expect("error" in mismatch && String(mismatch.error)).toContain(
    "not a query's answer",
  );
  stream.write(line({ done: true, queries: 0, timings: [] }));
  stream.close();
  unsubscribe();
});

it("fails every part still pending with the stop line's refusal, and keeps what landed", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const result = client.query(
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const stream = await started(reads, 0);
  const signal = new AbortController().signal;
  const later = settled(
    pagePart(client, blockIn(client, "0.1"), "notice:current", signal),
  );
  stream.write(
    line({ block: "0.0", part: "tile:0:current", answer: answer(7) }),
  );
  stream.write(
    line({
      error: {
        status: 413,
        code: "demo_result_too_large",
        message: "Too large",
        value: 1048577,
      },
    }),
  );
  stream.close();
  const snapshot = await result;
  expect(snapshot.phase).toBe("stopped");
  const failure = await later;
  expect(
    "error" in failure &&
      failure.error instanceof ApiError &&
      failure.error.kind,
  ).toBe("demo_result_too_large");
  expect(
    await pagePart(client, blockIn(client, "0.0"), "tile:0:current", signal),
  ).toEqual(answer(7));
  // A part asked for after the stop fails the same way, with no read of its own.
  const after = await settled(
    pagePart(client, blockIn(client, "3.0"), "table", signal),
  );
  expect(
    "error" in after && after.error instanceof ApiError && after.error.kind,
  ).toBe("demo_result_too_large");
  expect(reads).toHaveLength(1);
});

it("fails the pending parts when the read itself fails or its body ends early", async () => {
  served.answer = () =>
    Promise.resolve(
      Response.json(
        { error: "demo_busy", message: "The demo is busy." },
        { status: 429, headers: { "Retry-After": "3" } },
      ),
    );
  const client = new QueryClient();
  const observer = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const unsubscribe = observer.subscribe(() => undefined);
  await vi.waitFor(() => {
    expect(client.getQueryData(KEY)).toBeDefined();
  });
  const part = await settled(
    pagePart(
      client,
      blockIn(client, "0.0"),
      "tile:0:current",
      new AbortController().signal,
    ),
  );
  expect(
    "error" in part &&
      part.error instanceof ApiError && [
        part.error.status,
        part.error.retryAfter,
      ],
  ).toEqual([429, 3]);
  unsubscribe();

  const reads = serveReads();
  const cut = new QueryClient();
  const result = settled(
    cut.query(pageReadQuery("sales/overview", {}, null, VIEWER)),
  );
  const stream = await started(reads, 0);
  stream.write(
    line({ block: "0.0", part: "tile:0:current", answer: answer(1) }),
  );
  stream.close();
  const ended = await result;
  expect(
    "error" in ended && ended.error instanceof ApiError && ended.error.kind,
  ).toBe("page_read.incomplete");
});

it("aborts the old read and starts a new one when the filters change, and the old stream writes nothing more", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const week = pageReadQuery(
    "sales/overview",
    { period: "last_7_days" },
    null,
    VIEWER,
  );
  const month = pageReadQuery(
    "sales/overview",
    { period: "last_30_days" },
    null,
    VIEWER,
  );
  const observer = new QueryObserver(client, week);
  const unsubscribe = observer.subscribe(() => undefined);
  const first = await started(reads, 0);
  first.write(
    line({ block: "0.0", part: "tile:0:current", answer: answer(1) }),
  );
  await vi.waitFor(() => {
    expect(client.getQueryData(week.queryKey)?.parts.size).toBe(1);
  });
  const old = blockIn(client, "0.1", week.queryKey);
  const waiting = settled(
    pagePart(client, old, "notice:current", new AbortController().signal),
  );
  observer.setOptions(month);
  await started(reads, 1);
  expect(reads[0]?.signal.aborted).toBe(true);
  expect(reads.map((read) => read.body)).toEqual([
    {
      filters: { period: "last_7_days" },
      inline_complete: true,
      defer_kpi_comparison_series: true,
    },
    {
      filters: { period: "last_30_days" },
      inline_complete: true,
      defer_kpi_comparison_series: true,
    },
  ]);
  // The new read is a new generation; the old one's waiting parts never land.
  expect(
    blockIn(client, "0.1", month.queryKey).read.generation,
  ).toBeGreaterThan(old.read.generation);
  const left = await waiting;
  expect(
    "error" in left && left.error instanceof DOMException && left.error.name,
  ).toBe("AbortError");
  // Back on the old filters, the cut-short read is stale and reads again.
  observer.setOptions(week);
  await started(reads, 2);
  const fresh = blockIn(client, "0.1", week.queryKey).read.generation;
  expect(fresh).toBeGreaterThan(old.read.generation);
  // The old stream answers late: none of it lands over the new read.
  first.write(
    line({ block: "0.1", part: "notice:current", answer: answer(2) }),
  );
  first.write(line({ done: true, queries: 2, timings: [] }));
  await flush();
  await flush();
  const now = client.getQueryData(week.queryKey);
  expect(now?.generation).toBe(fresh);
  expect(now?.phase).toBe("reading");
  expect(now?.parts.size).toBe(0);
  unsubscribe();
});

it("starts its own read for another viewer, never reusing one person's answers", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const first = client.query(pageReadQuery("sales/overview", {}, null, VIEWER));
  const stream = await started(reads, 0);
  stream.write(line({ block: "0.0", part: "table", answer: answer(1) }));
  stream.write(line({ done: true, queries: 1, timings: [] }));
  stream.close();
  expect((await first).phase).toBe("done");
  const second = settled(
    client.query(pageReadQuery("sales/overview", {}, null, "person:b")),
  );
  const other = await started(reads, 1);
  expect(reads).toHaveLength(2);
  expect(
    client.getQueryData(
      pageReadQuery("sales/overview", {}, null, "person:b").queryKey,
    )?.parts.size,
  ).toBe(0);
  other.close();
  await second;
});

it("fails the read on a line it cannot read and stops reading the body", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const result = settled(
    client.query(pageReadQuery("sales/overview", {}, null, VIEWER)),
  );
  const stream = await started(reads, 0);
  stream.write(
    line({ block: "0.0", part: "tile:0:current", answer: answer(1) }),
  );
  stream.write('{"block":"0.1"}\n');
  const failure = await result;
  expect(
    "error" in failure &&
      failure.error instanceof ApiError &&
      failure.error.kind,
  ).toBe("page_read.unreadable");
  // The answer before it stays; the body is no longer read.
  expect(client.getQueryData(KEY)?.parts.size).toBe(1);
  expect(() => {
    stream.write(line({ done: true, queries: 1, timings: [] }));
  }).toThrow();
});

const STATEMENT_BLOCK = {
  inputs: {
    block: "statement",
    label: "partners.name",
    dataset: "shop",
    draw: "statement.js",
  },
  filters: pageFilters([], {}, { today: "2026-12-02", weekStarts: "monday" }),
  parameter: { name: "partner", dimension: "partners.partner", value: "acme" },
  width: "full",
  theme: "light",
} as const;

/** The block queries a drawn block runs inside its own, by their kind. */
const innerQueries = (client: QueryClient, kind: string) =>
  client.getQueryCache().findAll({ queryKey: ["pages", kind] });

it("settles a drawn block's waiting part when its read is cancelled mid-stream, and leaves nothing fetching", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const page = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const leavePage = page.subscribe(() => undefined);
  const stream = await started(reads, 0);
  const drawn = new QueryObserver(
    client,
    customDataQuery(
      STATEMENT_BLOCK,
      undefined,
      null,
      undefined,
      blockIn(client, "0.0"),
    ),
  );
  const leaveBlock = drawn.subscribe(() => undefined);
  await vi.waitFor(() => {
    expect(
      innerQueries(client, "statement").map((query) => query.state.fetchStatus),
    ).toEqual(["fetching"]);
  });
  // The reader leaves mid-stream: React Query cancels the read and puts it
  // back to its last snapshot, still "reading" but fetching no more.
  leavePage();
  expect(reads[0]?.signal.aborted).toBe(true);
  await vi.waitFor(() => {
    expect(drawn.getCurrentResult().status).toBe("error");
  });
  expect(drawn.getCurrentResult().error?.name).toBe("AbortError");
  expect(
    innerQueries(client, "statement").map((query) => query.state.fetchStatus),
  ).toEqual(["idle"]);
  expect(client.getQueryCache().hasListeners()).toBe(false);
  leaveBlock();
  stream.close();
});

it("cancels a drawn block's inner part reads when the block's own query is cancelled", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const page = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const leavePage = page.subscribe(() => undefined);
  await started(reads, 0);
  const drawn = new QueryObserver(
    client,
    customDataQuery(
      STATEMENT_BLOCK,
      undefined,
      null,
      undefined,
      blockIn(client, "0.0"),
    ),
  );
  const leaveBlock = drawn.subscribe(() => undefined);
  await vi.waitFor(() => {
    expect(
      innerQueries(client, "statement").map((query) => query.state.fetchStatus),
    ).toEqual(["fetching"]);
  });
  // The block leaves while the read goes on: its inner read stops with it.
  leaveBlock();
  await vi.waitFor(() => {
    expect(
      innerQueries(client, "statement").map((query) => query.state.fetchStatus),
    ).toEqual(["idle"]);
  });
  expect(client.getQueryCache().hasListeners()).toBe(false);
  expect(client.getQueryData(KEY)?.phase).toBe("reading");
  leavePage();
});

it("looks the read up once per waiting part, however many lines land and blocks listen", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const page = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const leavePage = page.subscribe(() => undefined);
  const stream = await started(reads, 0);
  // Every block on a page listens to the read's generation.
  const listening = Array.from({ length: 12 }, () =>
    new QueryObserver(client, {
      ...pageReadQuery("sales/overview", {}, null, VIEWER),
      enabled: false,
    }).subscribe(() => undefined),
  );
  const blocks = Array.from({ length: 12 }, (_, index) =>
    blockIn(client, `0.${String(index)}`),
  );
  const find = vi.spyOn(client.getQueryCache(), "find");
  const parts = blocks.map((block) =>
    settled(pagePart(client, block, "table", new AbortController().signal)),
  );
  for (const [index, block] of blocks.entries())
    stream.write(
      line({ block: block.block, part: "table", answer: answer(index) }),
    );
  stream.write(line({ done: true, queries: 12, timings: [] }));
  stream.close();
  expect((await Promise.all(parts)).map((part) => "value" in part)).toEqual(
    blocks.map(() => true),
  );
  expect(find).toHaveBeenCalledTimes(blocks.length);
  for (const stop of listening) stop();
  leavePage();
});

it("fails a guide block's figures with the block's own refusal", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const result = client.query(
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const stream = await started(reads, 0);
  const figure = settled(
    pagePart(
      client,
      blockIn(client, "0.0"),
      `${partNames.figure({ dataset: "shop", metric: "orders" })}:current`,
      new AbortController().signal,
    ),
  );
  stream.write(
    line({
      block: "0.0",
      part: partNames.figures,
      error: { status: 403, code: "forbidden", message: "Not yours" },
    }),
  );
  const failure = await figure;
  expect(
    "error" in failure &&
      failure.error instanceof ApiError &&
      failure.error.kind,
  ).toBe("forbidden");
  stream.write(line({ done: true, queries: 0, timings: [] }));
  stream.close();
  await result;
});

it("fails a part whose read is not in the cache instead of waiting for it", async () => {
  const client = new QueryClient();
  const failure = await settled(
    pagePart(
      client,
      { read: { key: KEY, generation: 1 }, block: "0.0" },
      "table",
      new AbortController().signal,
    ),
  );
  expect("error" in failure && String(failure.error)).toContain(
    "is not in the cache",
  );
});

const PIVOT_BLOCK = {
  inputs: {
    block: "pivot",
    rows: "dim_ecommerce_high_level__countries.shipping_country_code",
    columns: "dim_products_base__products.product_category",
    metrics: [{ metric: "total_net_sales_excl_vat", dataset: "shop" }],
    draw: "pivot.js",
  },
  filters: pageFilters([], {}, { today: "2026-12-02", weekStarts: "monday" }),
  parameter: null,
  width: "full",
  theme: "light",
} as const;
const PIVOT_DESCRIPTORS = {
  "shop.total_net_sales_excl_vat": {
    format: "#,##0",
    tags: [],
    values: { date: "dim_ecommerce_high_level__dates.calendar_date" },
  },
} as never;
const pivotAnswer = {
  ...answer(0),
  result_id: "pivot-cells",
  total_rows: 1,
  result: {
    fields: [
      "shipping_country_code",
      "product_category",
      "total_net_sales_excl_vat",
    ],
    records: [["DK", "Retail", 12]],
  },
};

it("gives a drawn pivot its first metric's parts from the page read, without running them again", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const page = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const leavePage = page.subscribe(() => undefined);
  const stream = await started(reads, 0);
  const drawn = new QueryObserver(
    client,
    customDataQuery(
      PIVOT_BLOCK,
      undefined,
      VIEWER,
      PIVOT_DESCRIPTORS,
      blockIn(client, "0.0"),
    ),
  );
  const leaveBlock = drawn.subscribe(() => undefined);
  stream.write(
    line({ block: "0.0", part: "pivot:0:cells", answer: pivotAnswer }),
  );
  await vi.waitFor(() => {
    expect(drawn.getCurrentResult().status).toBe("success");
  });
  expect(drawn.getCurrentResult().data).toMatchObject({
    data: [
      {
        metric: "total_net_sales_excl_vat",
        parts: {
          cells: {
            cells: [{ r: "DK", c: "Retail", v: 12 }],
            csv: "/api/v1/query-results/pivot-cells.csv",
          },
        },
      },
    ],
  });
  // Only the page read went to the server.
  expect(reads).toHaveLength(1);
  leaveBlock();
  stream.close();
  leavePage();
});

it("gives the built-in pivot its first metric from the page read", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const page = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null, VIEWER),
  );
  const leavePage = page.subscribe(() => undefined);
  const stream = await started(reads, 0);
  stream.write(
    line({ block: "1.0", part: "pivot:0:cells", answer: pivotAnswer }),
  );
  const source = blockIn(client, "1.0");
  const part = await client.query(
    pivotPartQuery(
      PIVOT_BLOCK.inputs,
      0,
      "cells",
      PIVOT_BLOCK.filters,
      null,
      VIEWER,
      PIVOT_DESCRIPTORS,
      partSource(source, partNames.pivot(0, "cells")),
    ),
  );
  expect(part.cells).toEqual([{ r: "DK", c: "Retail", v: 12 }]);
  expect(part.truncated).toBe(false);
  expect(reads).toHaveLength(1);
  stream.close();
  leavePage();
});
