import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { createBackend, retryQuery } from "./host";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const limited = () =>
  new ApiError(429, "rate_limited", "Too many queries", undefined, 5);

it("asks a limited query once more after its Retry-After and returns that answer", async () => {
  vi.useFakeTimers();
  const query = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(limited())
    .mockResolvedValueOnce("rows");
  const answer = retryQuery(query, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(query).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(answer).resolves.toBe("rows");
  expect(query).toHaveBeenCalledTimes(2);
});

/** What a page hears of a question held back by a limit. */
const heard = () => {
  const said: (string | number)[] = [];
  return {
    said,
    watch: {
      waits(ms: number) {
        said.push(ms);
        return () => {
          said.push("over");
        };
      },
      refused(error: ApiError) {
        said.push(error.status);
      },
    },
  };
};

it("tells the page of a wait at once and of its end", async () => {
  vi.useFakeTimers();
  const { said, watch } = heard();
  const query = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(limited())
    .mockResolvedValueOnce("rows");
  const answer = retryQuery(query, new AbortController().signal, watch);
  await vi.advanceTimersByTimeAsync(0);
  expect(said).toEqual([5000]);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(answer).resolves.toBe("rows");
  expect(said).toEqual([5000, "over"]);
});

it("tells the page when the last try is refused too, and not of any other failure", async () => {
  vi.useFakeTimers();
  const { said, watch } = heard();
  const refused = retryQuery(
    () => Promise.reject(limited()),
    new AbortController().signal,
    watch,
  ).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await refused).toMatchObject({ code: "rate_limited", status: 429 });
  expect(said).toEqual([5000, "over", 429]);
  const other = heard();
  await expect(
    retryQuery(
      () => Promise.reject(new ApiError(403, "forbidden", "No.")),
      new AbortController().signal,
      other.watch,
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect(other.said).toEqual([]);
});

it("never sends a waiting question again once its drawing is gone", async () => {
  vi.useFakeTimers();
  const { said, watch } = heard();
  const body = { error: "rate_limited", message: "Rate limited." };
  const post = vi.spyOn(api, "POST").mockImplementation(() =>
    Promise.resolve({
      data: undefined,
      error: body,
      response: new Response(JSON.stringify(body), {
        status: 429,
        headers: { "Retry-After": "8" },
      }),
    }),
  );
  const closed = new AbortController();
  const backend = createBackend(undefined, undefined, watch);
  const asked = Array.from({ length: 12 }, () =>
    backend
      .submitQuery(pagedRequest({ page: 1, pageSize: 10 }), closed.signal)
      .catch((error: unknown) => error),
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect(post).toHaveBeenCalledTimes(12);
  expect(said).toEqual(Array(12).fill(8000));
  closed.abort();
  await Promise.all(asked);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(post).toHaveBeenCalledTimes(12);
  expect(said.slice(12)).toEqual(Array(12).fill("over"));
  // One already closed when its refusal arrives does not wait at all.
  const late = retryQuery(
    () => Promise.reject(limited()),
    closed.signal,
    watch,
  ).catch((error: unknown) => error);
  await late;
  expect(said).toHaveLength(24);
});

it("carries the api's refusal across the frame bridge with its own message", async () => {
  const body = {
    error: "unavailable",
    message: "The query engine is busy. Retry in a few seconds.",
  };
  vi.spyOn(api, "POST").mockResolvedValueOnce({
    data: undefined,
    error: body,
    response: new Response(JSON.stringify(body), { status: 503 }),
  });
  const failure: unknown = await createBackend()
    .submitQuery(
      {
        dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }",
        input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
      },
      new AbortController().signal,
    )
    .catch((error: unknown) => error);
  // The SDK sends any error but a DataAppError as "The call failed." Reports
  // import no SDK module but the host and plugins, so the test knows the
  // class by its constructor (bundled as _DataAppError).
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).constructor.name).toMatch(/^_?DataAppError$/);
  expect(failure).toMatchObject({
    code: "internal_server_error",
    status: 503,
    message: "The query engine is busy. Retry in a few seconds.",
  });
});

const pagedRequest = (pagination: { page: number; pageSize: number }) => ({
  dataset: "ecommerce_sales",
  aql: "explore { measures { total_net_sales_excl_vat } }",
  input: {
    filters: [],
    conditions: [],
    sorts: [],
    dateDrills: [],
    pagination,
  },
});
const emptyAnswer = {
  columns: [],
  result: { records: [] },
  next_cursor: null,
  result_id: "r1",
};

it("sends a page size as limit and never the SDK's pagination key", async () => {
  const post = vi.spyOn(api, "POST").mockResolvedValue({
    data: emptyAnswer,
    error: undefined,
    response: new Response("{}", { status: 200 }),
  });
  await createBackend().submitQuery(
    pagedRequest({ page: 1, pageSize: 2 }),
    new AbortController().signal,
  );
  const body = (
    post.mock.calls[0]?.[1] as unknown as { body: Record<string, unknown> }
  ).body;
  expect(body.limit).toBe(2);
  expect(body.input).not.toHaveProperty("pagination");
});

it("refuses a page past the first and caps the limit", async () => {
  const post = vi.spyOn(api, "POST").mockResolvedValue({
    data: emptyAnswer,
    error: undefined,
    response: new Response("{}", { status: 200 }),
  });
  const failure: unknown = await createBackend()
    .submitQuery(
      pagedRequest({ page: 2, pageSize: 2 }),
      new AbortController().signal,
    )
    .catch((error: unknown) => error);
  expect((failure as Error).message).toContain("Paging past the first page");
  expect(post).not.toHaveBeenCalled();
  await createBackend().submitQuery(
    pagedRequest({ page: 1, pageSize: 1_000_000 }),
    new AbortController().signal,
  );
  expect(
    (post.mock.calls[0]?.[1] as unknown as { body: { limit: number } }).body
      .limit,
  ).toBe(50_000);
});

it("sends the SDK's timezone, week start and seeds to the api as they are", async () => {
  const post = vi.spyOn(api, "POST").mockResolvedValue({
    data: emptyAnswer,
    error: undefined,
    response: new Response("{}", { status: 200 }),
  });
  const options = {
    timezone: "Etc/UTC",
    weekStartDay: "monday",
    seeds: { referenceTime: "2026-12-17T00:00:00.000Z" },
  } as const;
  await createBackend().submitQuery(
    {
      dataset: "ecommerce_sales",
      aql: "explore { measures { total_net_sales_excl_vat } }",
      input: {
        filters: [],
        conditions: [],
        sorts: [],
        dateDrills: [],
        ...options,
      },
    },
    new AbortController().signal,
  );
  const body = (
    post.mock.calls[0]?.[1] as unknown as { body: { input: object } }
  ).body;
  expect(body.input).toMatchObject(options);
});

it("names a column whose values came masked and never says how", async () => {
  vi.spyOn(api, "POST").mockResolvedValue({
    data: {
      ...emptyAnswer,
      columns: ["email", "orders"].map((name) => ({
        name,
        arrow_type: "Utf8",
        db_type: "VARCHAR",
        semantic_type: "text",
      })),
      masked_fields: [{ field: "email", mask: "sha256" }],
    },
    error: undefined,
    response: new Response("{}", { status: 200 }),
  });
  const answer = await createBackend().submitQuery(
    pagedRequest({ page: 1, pageSize: 10 }),
    new AbortController().signal,
  );
  expect(answer.columns.map((column) => "masked" in column)).toEqual([
    true,
    false,
  ]);
  expect(JSON.stringify(answer)).not.toContain("sha256");
});

it.each([
  { person: "person:viewer", reader: "person:viewer:1", kept: true },
  // A stack open to everyone exports as anonymous.
  {
    person: "anonymous:anonymous",
    reader: "anonymous:anonymous:1",
    kept: true,
  },
  { person: "person:viewer", reader: "person:other:1", kept: false },
  { person: "person:viewer", reader: undefined, kept: false },
])(
  "exports to $person a file read for $reader: $kept",
  async ({ person, reader, kept }) => {
    vi.spyOn(api, "POST").mockResolvedValue({
      data: { ...emptyAnswer, result_id: "stored", total_rows: 0 },
      error: undefined,
      response: new Response("{}", { status: 200 }),
    });
    vi.spyOn(api, "GET").mockResolvedValue({
      data: new Response("value\n1\n").body as never,
      error: undefined,
      response: new Response("", {
        headers: reader === undefined ? {} : { "x-answered-for": reader },
      }),
    });
    const made = vi.fn(() => "blob:result");
    URL.createObjectURL = made;
    URL.revokeObjectURL = () => undefined;
    const backend = createBackend(undefined, () => person);
    if (backend.exportQuery === undefined) throw new Error("No export.");
    const outcome: unknown = await backend
      .exportQuery(
        { ...pagedRequest({ page: 1, pageSize: 10 }), format: "csv" },
        new AbortController().signal,
      )
      .catch((error: unknown) => error);
    expect(made).toHaveBeenCalledTimes(kept ? 1 : 0);
    if (!kept)
      expect((outcome as Error).message).toContain(
        "not read for the person on this screen",
      );
  },
);

it.each([
  { name: "is not read yet", seen: [undefined], made: 0 },
  {
    name: "changes while the file arrives",
    seen: ["person:viewer", "person:other"],
    made: 0,
  },
])("exports nothing when the account $name", async ({ seen, made }) => {
  vi.spyOn(api, "POST").mockResolvedValue({
    data: { ...emptyAnswer, result_id: "stored", total_rows: 0 },
    error: undefined,
    response: new Response("{}", { status: 200 }),
  });
  vi.spyOn(api, "GET").mockResolvedValue({
    data: new Response("value\n1\n").body as never,
    error: undefined,
    response: new Response("", {
      headers: { "x-answered-for": "person:viewer:1" },
    }),
  });
  const saved = vi.fn(() => "blob:result");
  URL.createObjectURL = saved;
  let reads = 0;
  const backend = createBackend(undefined, () => seen[reads++]);
  if (backend.exportQuery === undefined) throw new Error("No export.");
  await expect(
    backend.exportQuery(
      { ...pagedRequest({ page: 1, pageSize: 10 }), format: "csv" },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect(saved).toHaveBeenCalledTimes(made);
});
