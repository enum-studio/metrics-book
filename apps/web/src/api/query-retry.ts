import { ApiError } from "./client";

/**
 * A stack without monitoring is a state to show, not a failure to retry. Nor
 * is monitoring that is down: the api already waited for it, and the page's
 * other parts do not need it.
 */
export const MONITORING_NOT_CONFIGURED = "ops.monitoring_not_configured";

/** A 429 waits as long as its Retry-After says, but never longer than this. */
export const RETRY_AFTER_CAP_MS = 10_000;
/** The wait after a 429 that names none. */
export const RETRY_AFTER_DEFAULT_MS = 2_000;

const rateLimited = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status === 429;

/**
 * A 429 says "try again later", so it is retried up to three times, each
 * after its Retry-After (queryRetryDelay). The demo's visitor meets it when
 * the address's or the server's query slots are full.
 */
export const rateLimitRetry = (failureCount: number, error: unknown): boolean =>
  failureCount < 3 && rateLimited(error);

export const queryRetry = (failureCount: number, error: unknown): boolean =>
  rateLimitRetry(failureCount, error) ||
  (failureCount < 3 &&
    (error instanceof TypeError ||
      (error instanceof ApiError &&
        error.kind !== MONITORING_NOT_CONFIGURED &&
        error.detail?.field !== "monitoring" &&
        (error.status === 0 || (error.status >= 500 && error.status < 600)))));

/**
 * The wait before the next try: a 429's Retry-After, at most 10 seconds and
 * 2 when it names none; for anything else React Query's own doubling from 1
 * second up to 30.
 */
export const queryRetryDelay = (
  failureCount: number,
  error: unknown,
): number =>
  rateLimited(error)
    ? Math.min(
        error.retryAfter === undefined
          ? RETRY_AFTER_DEFAULT_MS
          : error.retryAfter * 1000,
        RETRY_AFTER_CAP_MS,
      )
    : Math.min(1000 * 2 ** failureCount, 30_000);
