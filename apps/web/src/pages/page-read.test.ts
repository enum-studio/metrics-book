import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import {
  lineSplitter,
  pagePart,
  pageReadQuery,
  parseLine,
  partKey,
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
  const result = client.query(pageReadQuery("sales/overview", {}, null));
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
});

const KEY = pageReadQuery("sales/overview", {}, null).queryKey;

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

it("keeps each part as it lands: an answer resolves its block, a refusal fails it, the rest wait", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const observer = new QueryObserver(
    client,
    pageReadQuery("sales/overview", {}, null),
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

it("fails every part still pending with the stop line's refusal, and keeps what landed", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const result = client.query(pageReadQuery("sales/overview", {}, null));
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
    pageReadQuery("sales/overview", {}, null),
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
  const result = settled(cut.query(pageReadQuery("sales/overview", {}, null)));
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

it("aborts the old read and starts a new one when the filters change", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const observer = new QueryObserver(
    client,
    pageReadQuery("sales/overview", { period: "last_7_days" }, null),
  );
  const unsubscribe = observer.subscribe(() => undefined);
  const first = await started(reads, 0);
  first.write(
    line({ block: "0.0", part: "tile:0:current", answer: answer(1) }),
  );
  const old = blockIn(
    client,
    "0.1",
    pageReadQuery("sales/overview", { period: "last_7_days" }, null).queryKey,
  );
  observer.setOptions(
    pageReadQuery("sales/overview", { period: "last_30_days" }, null),
  );
  await started(reads, 1);
  expect(reads[0]?.signal.aborted).toBe(true);
  expect(reads.map((read) => read.body)).toEqual([
    { filters: { period: "last_7_days" } },
    { filters: { period: "last_30_days" } },
  ]);
  // The new read is a new generation; the old one's waiting parts never land.
  expect(
    blockIn(
      client,
      "0.1",
      pageReadQuery("sales/overview", { period: "last_30_days" }, null)
        .queryKey,
    ).read.generation,
  ).toBeGreaterThan(old.read.generation);
  // Back on the old filters, the cut-short read is stale and reads again.
  observer.setOptions(
    pageReadQuery("sales/overview", { period: "last_7_days" }, null),
  );
  await started(reads, 2);
  unsubscribe();
});

it("fails the read on a line it cannot read and stops reading the body", async () => {
  const reads = serveReads();
  const client = new QueryClient();
  const result = settled(
    client.query(pageReadQuery("sales/overview", {}, null)),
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
