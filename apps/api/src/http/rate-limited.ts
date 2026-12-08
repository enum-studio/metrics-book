/**
 * Better Auth's rate limiter answers 429 with `{ message }` and the wait in
 * `X-Retry-After`, a header no client looks for. This is the answer the api
 * gives everywhere else: `error: "rate_limited"`, and `Retry-After` in whole
 * seconds. An endpoint's own 429 (the password backoff) already names its
 * wait in `Retry-After`, which is kept. Any other response is returned as it is.
 */
export function asRateLimited(answered: Response): Response {
  if (answered.status !== 429) return answered;
  const wait = Math.max(
    1,
    Math.ceil(
      Number(
        answered.headers.get("x-retry-after") ??
          answered.headers.get("retry-after"),
      ),
    ) || 1,
  );
  return Response.json(
    {
      error: "rate_limited",
      message: `Too many requests. Retry after ${String(wait)} s.`,
      retry_after: wait,
    },
    {
      status: 429,
      headers: { "retry-after": String(wait), "cache-control": "no-store" },
    },
  );
}
