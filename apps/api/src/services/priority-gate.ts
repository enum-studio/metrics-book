/**
 * A gate that runs at most `size` calls at a time. A call waiting for a
 * place goes in order of its rank, lowest first, whatever order the calls
 * arrived in: a read's queries rank by their place on the page. A call whose
 * signal aborts while it waits leaves the queue with the signal's reason.
 */
export function priorityGate(
  size: number,
): (
  rank: number,
  signal?: AbortSignal,
) => <T>(call: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: { rank: number; start: () => void }[] = [];
  const release = () => {
    running -= 1;
    const next = waiting.shift();
    if (next !== undefined) {
      running += 1;
      next.start();
    }
  };
  /** Resolves true with a place, or false when the signal aborts first. */
  const place = (rank: number, signal?: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      if (running < size) {
        running += 1;
        resolve(true);
        return;
      }
      const waiter = {
        rank,
        start: () => {
          signal?.removeEventListener("abort", leave);
          resolve(true);
        },
      };
      const leave = () => {
        const at = waiting.indexOf(waiter);
        if (at !== -1) waiting.splice(at, 1);
        resolve(false);
      };
      signal?.addEventListener("abort", leave, { once: true });
      const at = waiting.findIndex((other) => other.rank > rank);
      waiting.splice(at === -1 ? waiting.length : at, 0, waiter);
    });
  return (rank, signal) =>
    async <T>(call: () => Promise<T>): Promise<T> => {
      signal?.throwIfAborted();
      // Only an aborted signal leaves the queue without a place.
      if (!(await place(rank, signal))) signal?.throwIfAborted();
      try {
        return await call();
      } finally {
        release();
      }
    };
}

/**
 * Runs work in its order: each lane takes the next item as its last one
 * settles. The first item, the block nearest the top of the page, shares the
 * read with only `first` lanes, so its checks are not slowed by the whole
 * page's; once it settles, `size` lanes run the rest. Every item settles
 * before the pool answers or fails.
 */
export async function inPool(
  work: readonly (() => Promise<void>)[],
  size: number,
  first = size,
) {
  let next = 0;
  const errors: unknown[] = [];
  let headSettled = () => {};
  const head = new Promise<void>((resolve) => (headSettled = resolve));
  const lane = async () => {
    while (next < work.length) {
      const at = next++;
      const item = work.at(at);
      if (item === undefined) return;
      try {
        await item();
      } catch (error) {
        errors.push(error);
      } finally {
        if (at === 0) headSettled();
      }
    }
  };
  const lanes = Math.min(size, work.length);
  const early = Math.min(first, lanes);
  await Promise.all([
    ...Array.from({ length: early }, () => lane()),
    ...Array.from({ length: lanes - early }, () => head.then(lane)),
  ]);
  if (errors.length > 0) throw errors[0];
}
