/** A holder waited longer than its turn allows. */
export class SlotWaitExpired extends Error {
  constructor(waitMs: number) {
    super(`No slot was free within ${String(waitMs)} ms`);
    this.name = "SlotWaitExpired";
  }
}

/**
 * At most `limit` holders at once, and `perOwner` of them for one owner. The rest wait their turn, first come first
 * served, for up to `waitMs`, and then fail with SlotWaitExpired. A release
 * hands its slot straight to the longest waiting holder who may take it, and
 * only the first call of a release counts.
 */
export function slots(limit: number, waitMs: number, perOwner = limit) {
  if ([limit, perOwner].some((each) => !Number.isInteger(each) || each < 1))
    throw new Error("A slot limit is a whole number of at least 1");
  if (!Number.isFinite(waitMs) || waitMs < 0)
    throw new Error(
      "A slot wait is a finite number of milliseconds, at least 0",
    );
  let held = 0;
  const holding = new Map<string, number>();
  const waiting: { owner: string; grant: () => void }[] = [];
  const heldBy = (owner: string) => holding.get(owner) ?? 0;
  const fits = (owner: string) => held < limit && heldBy(owner) < perOwner;
  function take(owner: string) {
    held += 1;
    holding.set(owner, heldBy(owner) + 1);
  }
  function release(owner: string) {
    held -= 1;
    if (heldBy(owner) === 1) holding.delete(owner);
    else holding.set(owner, heldBy(owner) - 1);
    const at = waiting.findIndex((waiter) => fits(waiter.owner));
    const [next] = at < 0 ? [] : waiting.splice(at, 1);
    if (next === undefined) return;
    take(next.owner);
    next.grant();
  }
  function once(owner: string) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release(owner);
    };
  }
  return {
    get held() {
      return held;
    },
    get waiting() {
      return waiting.length;
    },
    async hold(owner = ""): Promise<() => void> {
      if (fits(owner)) {
        take(owner);
        return once(owner);
      }
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          owner,
          grant: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        const timer = setTimeout(() => {
          const at = waiting.indexOf(waiter);
          if (at >= 0) waiting.splice(at, 1);
          reject(new SlotWaitExpired(waitMs));
        }, waitMs);
        waiting.push(waiter);
      });
      return once(owner);
    },
  };
}
