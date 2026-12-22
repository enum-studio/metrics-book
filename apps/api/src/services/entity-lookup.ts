import type { Principal } from "../access/principal.js";
import { openPrepaidRead, type QueryService } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";

/** The open entity of an entity page, where the reader would read it. */
export type EntityKey = {
  /** A dataset that holds the entities, one the reader may query. */
  dataset: string;
  /** The entity's key dimension. */
  dimension: string;
  value: string;
};

/**
 * Whether the reader sees a row of the entity with this key (issue #904). An
 * entity page for a key they do not see answers as a missing page does.
 */
export type EntityLookup = (
  principal: Principal,
  entity: EntityKey,
  requestId?: string,
) => Promise<boolean>;

/**
 * Looks the key up as the reader, through the query service every page read
 * uses: Cerbos decides it, the audit records it, and the reader's row rules
 * and masking apply. One row of the key alone, with no period and no other
 * filter: an entity with nothing in a period is still there.
 *
 * A key no row has and a key a rule hides from the reader run the same query
 * and both come back with no row, so they answer the same. A key the reader
 * may see only masked is not theirs to open. A refusal of the lookup (a bad
 * value for the field, a dataset or tag refused) is the reader's answer too,
 * so it is not found; a temporary failure (429, 5xx) is passed on, since it
 * says nothing about the key.
 *
 * It pays as a page read does: a browser session's lookup, the hover prefetch
 * of an entity page included, draws on the browser bucket, so opening pages
 * does not spend the reader's query tokens. Any other reader pays one query
 * token, as for any query.
 */
export function createEntityLookup(
  /** Asked for on each lookup: the query service is built after the page service. */
  queries: () => Pick<QueryService, "queryDataset" | "queryPageDataset">,
  limiter: RateLimiter,
): EntityLookup {
  return async (principal, { dataset, dimension, value }, requestId) => {
    const service = queries();
    const input = {
      dataset,
      // The picker's own query of the entities (entitiesAql), without a label.
      aql: `explore { dimensions { entity_key: ${dimension} } }`,
      limit: 1,
      page_size: 1,
      input: {
        filters: [{ field: dimension, operator: "is", values: [value] }],
        conditions: [],
        sorts: [],
        dateDrills: [],
      },
    };
    try {
      const prepaid = await openPrepaidRead(limiter, principal);
      const options = {
        prepaid,
        ...(requestId !== undefined && { requestId }),
      };
      // A complete answer of one row is never stored.
      const answer = await (service.queryPageDataset === undefined
        ? service.queryDataset(principal, input, options)
        : service.queryPageDataset(principal, input, options));
      const masked =
        answer.masked_fields?.some(({ field }) => field === "entity_key") ===
        true;
      return !masked && answer.result.records.length > 0;
    } catch (error) {
      if (
        error instanceof ServiceError &&
        error.status < 500 &&
        error.status !== 429
      )
        return false;
      throw error;
    }
  };
}
