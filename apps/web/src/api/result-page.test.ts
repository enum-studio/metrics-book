import type * as apiClient from "./client";
import { afterEach, expect, it, vi } from "vitest";
import { RESULT_PENDING_TRIES, resultPage } from "./result-page";

vi.mock("./client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pending = () =>
  Response.json(
    {
      error: "result_pending",
      message: "The result is being prepared. Retry this link shortly.",
      field: null,
      value: null,
      rule: null,
      suggestion: null,
    },
    { status: 503, headers: { "Retry-After": "1" } },
  );
const page = () =>
  Response.json({
    result_id: "00000000-0000-4000-8000-000000000001",
    next_cursor: null,
    total_rows: 1,
    columns: [],
    result: { fields: ["n"], records: [["1"]] },
  });

it("asks again for a page whose result is still being published, after its Retry-After", async () => {
  vi.useFakeTimers();
  const answers = [pending(), pending(), page()];
  const fetch = vi.fn(() => Promise.resolve(answers.shift() ?? page()));
  vi.stubGlobal("fetch", fetch);
  const read = resultPage(
    "00000000-0000-4000-8000-000000000001",
    "c",
    1000,
    new AbortController().signal,
  );
  await vi.advanceTimersByTimeAsync(2000);
  await expect(read).resolves.toMatchObject({
    result: { records: [["1"]] },
  });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("gives up after its tries, and at once on any other refusal or an abort", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(pending())),
  );
  const stuck = resultPage("id", "c", 1000, new AbortController().signal);
  const caught = stuck.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(RESULT_PENDING_TRIES * 1000);
  expect(await caught).toMatchObject({ kind: "result_pending" });

  const failed = vi.fn(() =>
    Promise.resolve(
      Response.json(
        {
          error: "result_publication_failed",
          message: "The result could not be published. Run the query again.",
          field: null,
          value: null,
          rule: null,
          suggestion: null,
        },
        { status: 409 },
      ),
    ),
  );
  vi.stubGlobal("fetch", failed);
  await expect(
    resultPage("id", "c", 1000, new AbortController().signal),
  ).rejects.toMatchObject({ kind: "result_publication_failed" });
  expect(failed).toHaveBeenCalledTimes(1);

  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(pending())),
  );
  const stop = new AbortController();
  const aborted = resultPage("id", "c", 1000, stop.signal).catch(
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(10);
  stop.abort();
  expect(await aborted).toBe(stop.signal.reason);
});
