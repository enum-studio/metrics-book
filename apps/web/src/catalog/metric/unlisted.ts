import { ApiError } from "../../api/client";

/**
 * The api keeps owners, followers, questions and alerts to the metrics the
 * catalog lists, so a hidden metric's side requests are refused like this. Its
 * page leaves those parts out: the definition above them was read.
 */
export function isUnlisted(error: unknown): boolean {
  return error instanceof ApiError && error.kind === "metric_not_found";
}
