// One read at a time per kept answer and reader shape. A reader that would
// run the same query as a read already at anfra waits for it, then looks up
// the answer that read kept, like every later reader: through its own proof
// of the kept SQL and its own masking, so joining changes how soon an answer
// is kept, never who is served what.

/** A read that leads its key: started once anfra admits its first call. */
export type AnswerFlightLead = {
  /** anfra admitted the read: a reader may wait for it from now on. */
  start: () => void;
  /** The read kept its answer or stopped; whoever waits looks it up now. */
  end: () => void;
};

export type AnswerFlights = ReturnType<typeof answerFlights>;

/**
 * A flight's key is the kept answer's key and the reader's shape
 * (`accessVersion`): readers of one shape decide the same mask set, so a
 * reader waits only for a read whose rows it may be served. A flight is
 * joined only once anfra admitted it: a read still queued, such as a warm-up
 * read behind live readers, would make the reader wait behind the queue.
 */
export function answerFlights() {
  const flights = new Map<
    string,
    { started: boolean; done: Promise<void>; finish: () => void }
  >();
  return {
    /** Leads the key's read, unless another read leads it. */
    lead(key: string): AnswerFlightLead | undefined {
      if (flights.has(key)) return undefined;
      let finish = () => {};
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const flight = { started: false, done, finish };
      flights.set(key, flight);
      return {
        start: () => {
          flight.started = true;
        },
        end: () => {
          if (flights.get(key) === flight) flights.delete(key);
          flight.finish();
        },
      };
    },
    /** The key's read when anfra is running it, to wait for. */
    running(key: string): Promise<void> | undefined {
      const flight = flights.get(key);
      return flight?.started ? flight.done : undefined;
    },
    get size() {
      return flights.size;
    },
  };
}

/** Waits for a flight to end, or throws the signal's reason first. */
export async function joinFlight(
  flight: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(signal.reason as Error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([flight, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
