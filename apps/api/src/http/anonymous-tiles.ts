import { ANONYMOUS_LIMITS } from "../config.js";
import { unavailable } from "../services/service-error.js";
import { SlotWaitExpired, slots } from "../services/slots.js";
import { withQueryResponse } from "./query-response.js";

type Settings = Pick<
  typeof ANONYMOUS_LIMITS,
  | "tileAnswers"
  | "tileAnswersPerAddress"
  | "tileSendMs"
  | "tileSendBytesPerSecond"
  | "waitMs"
>;

/**
 * Holds the map tile answers of anonymous callers that are not yet sent, over
 * all of them and for each address. An answer waits in the api's memory until
 * its client reads it, so it counts until it has been sent or its connection
 * has closed, not until its handler returns. One whose client stops reading is
 * cut, so nobody keeps a place for long.
 */
export function createTileAnswers(settings: Settings = ANONYMOUS_LIMITS) {
  const answers = slots(
    settings.tileAnswers,
    settings.waitMs,
    settings.tileAnswersPerAddress,
  );
  return {
    get held() {
      return answers.held;
    },
    get waiting() {
      return answers.waiting;
    },
    send(
      bindings: unknown,
      address: string,
      signal: AbortSignal,
      work: () => Promise<Response>,
    ): Promise<Response> {
      return withQueryResponse(
        bindings,
        signal,
        async (ended) => {
          const release = await answers
            .hold(address)
            .catch((cause: unknown) => {
              throw cause instanceof SlotWaitExpired
                ? unavailable(cause)
                : cause;
            });
          if (ended === undefined)
            // No connection to wait for: a request made inside the process.
            return work().finally(release);
          if (ended.aborted) release();
          ended.throwIfAborted();
          ended.addEventListener("abort", release, { once: true });
          return work();
        },
        {
          graceMs: settings.tileSendMs,
          minimumBytesPerSecond: settings.tileSendBytesPerSecond,
        },
      );
    },
  };
}
