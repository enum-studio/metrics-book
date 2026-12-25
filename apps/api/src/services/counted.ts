import type { Principal } from "../access/principal.js";
import type { RateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";

/** Refusals past a window's first, which a loop would fill the log with. */
export const unrecorded = new WeakSet<ServiceError>();

/** Takes `tokens` from the bucket `id` names, or refuses. */
export async function count(
  limiter: Pick<RateLimiter, "take">,
  principal: Principal,
  id: string,
  message: string,
  tokens = 1,
) {
  for (let taken = 0; taken < tokens; taken += 1) {
    const answer = await limiter.take({ ...principal, id }, true);
    if (answer.allowed) continue;
    const refusal = new ServiceError(
      429,
      "rate_limited",
      `${message} Retry after ${String(answer.retryAfter)} s.`,
      answer.retryAfter,
    );
    if (answer.first !== true) unrecorded.add(refusal);
    throw refusal;
  }
}
