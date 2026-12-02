/** A home's tiles run at most this many values reads at once. */
export const TILE_READS_AT_ONCE = 2;

type Waiting = { place: number; start: () => void };

const left = () => new DOMException("The tile left the page.", "AbortError");

/** Settles only when the signal aborts: its tile left the page. */
const aborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    if (signal?.aborted === true) {
      reject(left());
      return;
    }
    signal?.addEventListener(
      "abort",
      () => {
        reject(left());
      },
      { once: true },
    );
  });

/**
 * A queue for the values reads of a home's tiles. The demo's visitor gets a
 * few query slots per address, so eight tiles reading at once would see most
 * of their reads refused with 429. Reads start lowest place first, so the
 * top-left numbers come first, and a retried read keeps its place. A read
 * whose signal aborts, because its tile left the page, gives up its turn or
 * its slot at once.
 */
export function createTileReads(atOnce = TILE_READS_AT_ONCE) {
  let running = 0;
  const waiting: Waiting[] = [];
  const next = () => {
    while (running < atOnce) {
      const first = waiting.shift();
      if (first === undefined) return;
      running += 1;
      first.start();
    }
  };
  /** Resolves once the read holds a slot. */
  const slot = (place: number, signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(left());
        return;
      }
      const entry: Waiting = { place, start: resolve };
      signal?.addEventListener(
        "abort",
        () => {
          const index = waiting.indexOf(entry);
          if (index < 0) return;
          waiting.splice(index, 1);
          reject(left());
        },
        { once: true },
      );
      // After every read of the same place or before, so ties keep their order.
      const after = waiting.findIndex((other) => other.place > place);
      waiting.splice(after < 0 ? waiting.length : after, 0, entry);
      next();
    });
  return async function run<T>(
    place: number,
    read: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    await slot(place, signal);
    try {
      return await Promise.race([read(), aborted(signal)]);
    } finally {
      running -= 1;
      next();
    }
  };
}

/** The one queue every tile on the home shares. */
export const tileReads = createTileReads();
