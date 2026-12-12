import type { QueryService } from "./query.js";

/**
 * The read for a service that uses its answer once and never hands out its
 * result_id: queryPageDataset, so a one-page answer writes nothing to the
 * result store; queryDataset where a service has no queryPageDataset.
 */
export const unstoredQuery = (
  queries: Pick<QueryService, "queryDataset" | "queryPageDataset">,
): NonNullable<QueryService["queryPageDataset"]> =>
  queries.queryPageDataset ?? queries.queryDataset;
