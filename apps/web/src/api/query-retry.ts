import { ApiError } from "./client";

/** A stack without monitoring is a state to show, not a failure to retry. */
export const MONITORING_NOT_CONFIGURED = "ops.monitoring_not_configured";

export const queryRetry = (failureCount: number, error: unknown): boolean =>
  failureCount < 3 &&
  (error instanceof TypeError ||
    (error instanceof ApiError &&
      error.kind !== MONITORING_NOT_CONFIGURED &&
      (error.status === 0 || (error.status >= 500 && error.status < 600))));
