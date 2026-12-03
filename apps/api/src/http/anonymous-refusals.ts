import { ServiceError } from "../services/service-error.js";

export const ANONYMOUS_ANSWER_BYTES = 1024 * 1024;
/** How long one anonymous page export or page read may run in all. */
export const ANONYMOUS_PAGE_DEADLINE_MS = 15_000;

export function demoRefusal(
  code:
    "demo_busy" | "demo_rate_limited" | "demo_auth_limited" | "demo_disk_low",
  value: number,
  rule: string,
  retryAfter = 2,
  status: 429 | 503 = code === "demo_disk_low" ? 503 : 429,
) {
  return new ServiceError(
    status,
    code,
    "The public demo is busy. Retry shortly.",
    retryAfter,
    {
      field:
        code === "demo_disk_low" ? "disk_free_ratio" : "anonymous_requests",
      value,
      rule,
      suggestion: `Wait ${String(retryAfter)} seconds for the window or capacity to recover; a signed-in caller from a clean address is outside demo limits.`,
    },
  );
}
export function demoResultTooLarge(bytes: number, field = "answer_bytes") {
  return new ServiceError(
    400,
    "demo_result_too_large",
    "The result exceeds the public demo's byte allowance.",
    undefined,
    {
      field,
      value: bytes,
      rule: `Anonymous results and CSV downloads are each at most ${String(ANONYMOUS_ANSWER_BYTES)} bytes.`,
      suggestion:
        "Narrow the date range, select fewer columns or aggregate the query.",
    },
  );
}
