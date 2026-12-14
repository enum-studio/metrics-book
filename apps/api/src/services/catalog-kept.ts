/**
 * Values kept by the tag catalog they were worked out against: a masked
 * plan's proof (plan-proofs.ts) and a plan's binding to the recorded columns
 * (query-masking.ts). Threat model: "A masked plan's proof is kept with its
 * tag catalog".
 *
 * A value is kept under the catalog object, so the catalog's whole content
 * is in the key without hashing it. A kept catalog is the same object only
 * while its change mark holds, and only for one set of runs in force: any
 * committed write to what tagCatalog reads, and any publish or rollback, makes
 * the next read build a new object. No read reaches the old object's values
 * again; they stay counted against the budget until it drops them. The
 * caller's key holds everything else the value depends on.
 *
 * Each store is bounded three ways, each dropping the value used longest ago
 * first: a count per catalog, a size per value (a larger one is used and not
 * kept) and a size across every catalog. The caller counts a value's size.
 */
export type CatalogKept<V> = {
  /** The value kept for this catalog and key, made the most recently used. */
  get: (catalog: object, key: string) => V | undefined;
  /** Keeps a value counted as `bytes`, unless it is larger than one may be. */
  keep: (catalog: object, key: string, value: V, bytes: number) => void;
  /** What every catalog's values hold now, for tests. */
  size: () => { values: number; bytes: number };
};

export type CatalogKeptLimits = {
  perCatalog: number;
  maxBytes: number;
  budgetBytes: number;
};

export function catalogKept<V>(limits: CatalogKeptLimits): CatalogKept<V> {
  type Kept = {
    value: V;
    bytes: number;
    /** The catalog's values it is kept in, to drop it from them. */
    values: Map<string, Kept>;
    key: string;
  };
  const kept = new WeakMap<object, Map<string, Kept>>();
  /** Every kept value, used longest ago first. */
  const order = new Set<Kept>();
  let keptBytes = 0;

  const drop = (entry: Kept) => {
    if (!order.delete(entry)) return;
    keptBytes -= entry.bytes;
    if (entry.values.get(entry.key) === entry) entry.values.delete(entry.key);
  };

  return {
    get(catalog, key) {
      const found = kept.get(catalog)?.get(key);
      if (found === undefined) return undefined;
      // Most recently used last, in both orders: the value used longest ago
      // goes first, whichever limit drops it.
      order.delete(found);
      order.add(found);
      found.values.delete(key);
      found.values.set(key, found);
      return found.value;
    },
    keep(catalog, key, value, bytes) {
      if (bytes > limits.maxBytes) return;
      // Read when keeping, not before the work: another first value of this
      // catalog may have made its map while this one was worked out.
      let values = kept.get(catalog);
      if (values === undefined) {
        values = new Map();
        kept.set(catalog, values);
      }
      const earlier = values.get(key);
      if (earlier !== undefined) drop(earlier);
      const entry: Kept = { value, bytes, values, key };
      values.set(key, entry);
      order.add(entry);
      keptBytes += bytes;
      if (values.size > limits.perCatalog)
        for (const each of values.values()) {
          drop(each);
          break;
        }
      for (const oldest of order) {
        if (keptBytes <= limits.budgetBytes) break;
        drop(oldest);
      }
    },
    size: () => ({ values: order.size, bytes: keptBytes }),
  };
}
