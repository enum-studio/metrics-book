import { expect, it } from "vitest";
import { ApiError } from "./client";
import { queryRetry } from "./query-retry";

it("retries only network errors and 5xx up to three times", () => {
  for (const status of [400, 401, 403, 404, 429])
    expect(queryRetry(0, new ApiError(status, "refused", "Refused"))).toBe(
      false,
    );
  for (const error of [
    new TypeError("fetch failed"),
    new ApiError(0, "unreachable", "Offline"),
    new ApiError(503, "unavailable", "Unavailable"),
  ]) {
    expect(queryRetry(0, error)).toBe(true);
    expect(queryRetry(1, error)).toBe(true);
    expect(queryRetry(2, error)).toBe(true);
    expect(queryRetry(3, error)).toBe(false);
  }
  expect(queryRetry(0, new Error("Page fault"))).toBe(false);
  expect(
    queryRetry(
      0,
      new ApiError(503, "ops.monitoring_not_configured", "No monitoring"),
    ),
  ).toBe(false);
});
