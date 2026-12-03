/** A holder waited longer than its turn allows. */
export class SlotWaitExpired extends Error {
  constructor(waitMs: number) {
    super(`No slot was free within ${String(waitMs)} ms`);
    this.name = "SlotWaitExpired";
  }
}

/**
 * At most `limit` holders at once. The rest wait their turn, first come first
 * served, for up to `waitMs`, and then fail with SlotWaitExpired. A release
 * hands its slot straight to the longest waiting holder, and only the first
 * call of a release counts.
 */
export function slots(limit: number, waitMs: number) {
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error("A slot limit is a whole number of at least 1");
  if (!Number.isFinite(waitMs) || waitMs < 0)
    throw new Error(
      "A slot wait is a finite number of milliseconds, at least 0",
    );
  let held = 0;
  const waiting: (() => void)[] = [];
  function release() {
    const next = waiting.shift();
    if (next === undefined) held -= 1;
    else next();
  }
  function once() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }
  return {
    get held() {
      return held;
    },
    get waiting() {
      return waiting.length;
    },
    async hold(): Promise<() => void> {
      if (held < limit) {
        held += 1;
        return once();
      }
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          const at = waiting.indexOf(grant);
          if (at >= 0) waiting.splice(at, 1);
          reject(new SlotWaitExpired(waitMs));
        }, waitMs);
        waiting.push(grant);
      });
      return once();
    },
  };
}
