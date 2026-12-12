// One read at a time per kept answer and reader shape. A reader that would
// run the same query as a read anfra is already running waits for it, then
// looks up the answer that read kept, like every later reader: through its
// own Cerbos decision, audit, proof of the kept SQL and masking. Joining
// changes when a reader is answered, never what it is served.

/** After a read that kept nothing, readers of its key run their own this long. */
export const UNKEPT_MS = 60_000;
/** At most this many keys are remembered as keeping nothing. */
export const UNKEPT_KEYS_MAX = 10_000;

/** A read that leads its key. */
export type AnswerFlightLead = {
  /** anfra admitted the read past its lane's queue: readers may join it. */
  start: () => void;
  /**
   * The read ended. `kept: false`: it answered but kept nothing (too large,
   * a window of hours, SQL that may not replay), so readers of its key run
   * their own for a while instead of waiting for one that keeps nothing.
   * Without an outcome it failed or stopped, which says nothing of the next.
   */
  end: (outcome?: { kept: boolean }) => void;
};

export type AnswerFlights = ReturnType<typeof answerFlights>;

/**
 * A flight's key is the kept answer's key and the reader's shape
 * (`accessVersion`). The key decides only who waits for whom: a reader is
 * served the kept rows of the SQL it proved itself and of its own mask set,
 * which another principal of the same shape may not share. A flight is
 * joined only once anfra admitted its run: a read still queued, such as a
 * warm-up read behind live readers, would make a reader wait behind that
 * queue.
 */
export function answerFlights(now: () => number = Date.now) {
  const flights = new Map<
    string,
    { started: boolean; done: PromiseWithResolvers<undefined> }
  >();
  // Keys whose last read kept nothing, until when; the oldest first.
  const unkept = new Map<string, number>();
  const prune = () => {
    for (const [key, until] of unkept) {
      if (until > now() && unkept.size <= UNKEPT_KEYS_MAX) break;
      unkept.delete(key);
    }
  };
  return {
    /**
     * Leads the key's read, unless another read anfra admitted leads it or it
     * keeps nothing. A lead still queued, such as a warm read behind live
     * readers, passes to this read, so the readers after it join this one.
     */
    lead(key: string): AnswerFlightLead | undefined {
      prune();
      if (flights.get(key)?.started === true || (unkept.get(key) ?? 0) > now())
        return undefined;
      const flight = {
        started: false,
        done: Promise.withResolvers<undefined>(),
      };
      flights.set(key, flight);
      return {
        start: () => {
          flight.started = true;
        },
        end: (outcome) => {
          if (flights.get(key) !== flight) return;
          flights.delete(key);
          if (outcome?.kept === false) {
            unkept.delete(key);
            unkept.set(key, now() + UNKEPT_MS);
            prune();
          }
          flight.done.resolve(undefined);
        },
      };
    },
    /** The key's read when anfra is running it, to wait for. */
    running(key: string): Promise<undefined> | undefined {
      const flight = flights.get(key);
      return flight?.started ? flight.done.promise : undefined;
    },
    get size() {
      return flights.size;
    },
  };
}

/** Waits for a flight to end, or throws the signal's reason first. */
export async function joinFlight(
  flight: Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => {
    aborted.reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([flight, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
