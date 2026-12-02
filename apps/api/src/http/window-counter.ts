// A bounded map of per-key fixed-window counters. Each key also keeps its
// previous window, so a caller can estimate the rate over the last window
// without the reset that lets a steady sender look new at every boundary.
type Entry = {
  at: number;
  count: number;
  previousAt: number;
  previous: number;
};

export function createWindowCounter(capacity: number) {
  const entries = new Map<string, Entry>();
  return {
    /** Count one event unless the key reached maximum in its current window. */
    count(key: string, maximum: number, windowMs: number, consume = true) {
      const at = Date.now();
      let entry = entries.get(key);
      if (entry === undefined || at - entry.at >= windowMs) {
        if (!consume) return true;
        entries.delete(key);
        if (entries.size >= capacity) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
        entry = {
          at,
          count: 0,
          previousAt: entry?.at ?? 0,
          previous: entry?.count ?? 0,
        };
        entries.set(key, entry);
      }
      if (entry.count >= maximum) return false;
      if (consume) entry.count++;
      return true;
    },
    /**
     * Events in the last windowMs. The live window counts in full; an ended
     * window counts in proportion to how much of it lies inside that span,
     * as if its events were spread evenly.
     */
    recent(key: string, windowMs: number) {
      const entry = entries.get(key);
      if (entry === undefined) return 0;
      const since = Date.now() - windowMs;
      const share = (start: number) =>
        Math.max(0, start + windowMs - Math.max(start, since)) / windowMs;
      return (
        entry.count * share(entry.at) + entry.previous * share(entry.previousAt)
      );
    },
    get(key: string) {
      return entries.get(key);
    },
  };
}
