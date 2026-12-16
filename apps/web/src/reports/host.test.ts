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
