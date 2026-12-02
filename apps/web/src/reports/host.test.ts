import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { retryQuery } from "./host";

afterEach(() => {
  vi.useRealTimers();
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
