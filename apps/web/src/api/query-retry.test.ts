import { expect, it } from "vitest";
import { ApiError } from "./client";
import { queryRetry, queryRetryDelay, rateLimitRetry } from "./query-retry";

it("retries network errors, 5xx and 429 up to three times, and no other refusal", () => {
  for (const status of [400, 401, 403, 404])
    expect(queryRetry(0, new ApiError(status, "refused", "Refused"))).toBe(
      false,
    );
  for (const error of [
    new TypeError("fetch failed"),
    new ApiError(0, "unreachable", "Offline"),
    new ApiError(503, "unavailable", "Unavailable"),
    new ApiError(429, "demo_busy", "Busy", undefined, 1),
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

it("never waits out monitoring that is down, the api already did", () => {
  expect(
    queryRetry(
      0,
      new ApiError(503, "unavailable", "Down.", undefined, undefined, {
        error: "unavailable",
        field: "monitoring",
        value: "unavailable",
        rule: null,
        suggestion: null,
      }),
    ),
  ).toBe(false);
});

it("retries only a 429 when a read asks for rate limits alone", () => {
  expect(rateLimitRetry(2, new ApiError(429, "demo_busy", "Busy"))).toBe(true);
  expect(rateLimitRetry(3, new ApiError(429, "demo_busy", "Busy"))).toBe(false);
  expect(rateLimitRetry(0, new ApiError(503, "unavailable", "Down"))).toBe(
    false,
  );
});

it("waits a 429's Retry-After, at most 10 seconds and 2 when it names none, and doubles for anything else", () => {
  const busy = (retryAfter?: number) =>
    new ApiError(429, "demo_busy", "Busy", undefined, retryAfter);
  expect(queryRetryDelay(0, busy(3))).toBe(3_000);
  expect(queryRetryDelay(2, busy(60))).toBe(10_000);
  expect(queryRetryDelay(1, busy())).toBe(2_000);
  const down = new ApiError(503, "unavailable", "Down");
  expect([0, 1, 2, 5].map((count) => queryRetryDelay(count, down))).toEqual([
    1_000, 2_000, 4_000, 30_000,
  ]);
});
