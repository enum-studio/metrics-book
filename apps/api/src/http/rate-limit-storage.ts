import type { BetterAuthRateLimitStorage } from "@better-auth/core";
import { HTTPException } from "hono/http-exception";
import type { Pool } from "pg";
import { describeError } from "../auth/database-errors.js";
import type { Logger } from "../log.js";

// Better Auth's own rolling window, in Postgres's clock so every instance puts
// a request in the same window: a request inside the window counts when the
// count is under the maximum, one after it starts a new window at 1. One
// statement, so concurrent requests cannot all pass a stale read. A request
// over the maximum updates nothing: `counted` is then empty, and the row the
// statement read before it (the same snapshot) says how long to wait, so a
// refusal costs this one statement.
const COUNT = `with now_ms as (
    select (extract(epoch from now()) * 1000)::bigint as ms
  ),
  counted as (
    insert into rate_limit as r (id, key, count, last_request)
    select gen_random_uuid()::text, $1, 1, ms from now_ms
    on conflict (key) do update set
      count = case
        when r.last_request <= (select ms from now_ms) - $2::bigint then 1
        else r.count + 1 end,
      last_request = (select ms from now_ms)
    where r.last_request <= (select ms from now_ms) - $2::bigint
      or r.count < $3::int
    returning count
  )
  select (select count from counted) as count,
    greatest(1, ceil((seen.last_request + $2::bigint - now_ms.ms) / 1000.0))::int
      as retry_after
  from now_ms left join rate_limit seen on seen.key = $1`;

const SWEEP =
  "delete from rate_limit where last_request < (extract(epoch from now()) * 1000)::bigint - 86400000";

/**
 * A request the api cannot count is one it must refuse: 503, as the other
 * calls on a deadlined pool answer, and never a request let through
 * uncounted.
 */
function unavailable(): HTTPException {
  return new HTTPException(503, {
    res: Response.json(
      {
        error: "unavailable",
        message:
          "The api cannot check this request's rate limit right now. Retry in a few seconds.",
      },
      {
        status: 503,
        headers: { "cache-control": "no-store", "retry-after": "5" },
      },
    ),
  });
}

/**
 * Better Auth's rate-limit counts, in its `rate_limit` table, through a pool
 * with a statement deadline (deadlinedPool): a locked table or a stalled
 * server fails the count within the deadline, and the request is refused.
 *
 * What the log says of a failure is describeError's account of the database
 * error and nothing of the request: the key holds the client's address.
 */
export function databaseRateLimitStorage(
  pool: Pool,
  logger: Logger,
): BetterAuthRateLimitStorage {
  return {
    async consume(key, { window, max }) {
      const windowMs = window * 1000;
      let counted: { count: number | null; retry_after: number };
      try {
        const { rows } = await pool.query<typeof counted>(COUNT, [
          key,
          windowMs,
          max,
        ]);
        const [row] = rows;
        if (row === undefined)
          throw new Error("the rate limit counted nothing");
        counted = row;
      } catch (error) {
        logger.error(
          "the rate limit could not be counted",
          describeError(error),
        );
        throw unavailable();
      }
      if (counted.count === null)
        return { allowed: false, retryAfter: counted.retry_after };
      // A key's first request of a window is when old rows go. The request is
      // already counted and let through: a failed sweep only leaves rows for
      // the next one to try.
      if (counted.count === 1)
        await pool.query(SWEEP).catch((error: unknown) => {
          logger.error(
            "old rate limit rows could not be swept",
            describeError(error),
          );
        });
      return { allowed: true, retryAfter: null };
    },
  };
}
