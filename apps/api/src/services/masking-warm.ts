import { GRAPH_KEEPER_BACKOFF_MS, GRAPH_KEEPER_MS } from "./catalog-graph.js";
import type { QueryService } from "./query.js";

/**
 * Keeps the tag catalogs masking reads loaded, so a reader's first query in
 * a fresh process, or after a catalog sync or a publish, does not read one
 * whole (about 30 ms a dataset on a catalog of 7,000 nodes, against 0.5 ms
 * kept). At start it reads the catalogs of `first`, the datasets readers used
 * most recently; then, every GRAPH_KEEPER_MS, those of the datasets the cache
 * keeps, under the runs in force at that moment. Each read goes through the
 * same cache and the same snapshot rules as a reader's, and decides nothing
 * about any reader: masking, Cerbos and the plan proofs still run on every
 * query. While nothing changed a check is one change mark per dataset. A
 * failed check is reported, and the wait before the next doubles, up to
 * GRAPH_KEEPER_BACKOFF_MS; readers read the catalogs themselves meanwhile.
 */
export function keepTagCatalogsWarm(
  service: Pick<QueryService, "warmTagCatalogs">,
  first: readonly string[],
  failed: (error: unknown) => void,
  everyMs = GRAPH_KEEPER_MS,
): { ready: Promise<void>; stop(): Promise<void> } {
  let stopped = false;
  let wait = everyMs;
  let timer: NodeJS.Timeout | undefined;
  const once = async (datasets?: readonly string[]): Promise<boolean> => {
    try {
      await service.warmTagCatalogs?.(datasets);
      return true;
    } catch (error) {
      try {
        failed(error);
      } catch {
        // A report that fails must not stop the keeper or the process.
      }
      return false;
    }
  };
  // One check at a time: the next is scheduled only once this one ends.
  let running = Promise.resolve();
  const check = (datasets?: readonly string[]) => {
    running = once(datasets).then((passed) => {
      wait = passed ? everyMs : Math.min(wait * 2, GRAPH_KEEPER_BACKOFF_MS);
      if (stopped) return;
      timer = setTimeout(check, wait);
      timer.unref();
    });
  };
  check(first);
  return {
    ready: running,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
