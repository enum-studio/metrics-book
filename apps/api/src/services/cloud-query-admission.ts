import type { Pool } from "pg";
import { ServiceError, unavailable } from "./query.js";
import {
  warehouseIsMetered,
  type ResourceWarehouse,
} from "./warehouse-resource-metadata.js";

/** A semantic execution can issue provider work whose full cost is unknown here. */
export function cloudQueryAdmission(warehouse: ResourceWarehouse, pool: Pool) {
  if (!warehouseIsMetered(warehouse)) return undefined;
  return async () => {
    let configured: boolean;
    try {
      const result = await pool.query(
        "select 1 from warehouse_resource_policy where warehouse = $1 and configured",
        [warehouse],
      );
      configured = result.rows.length > 0;
    } catch (cause) {
      throw unavailable(cause);
    }
    if (configured)
      throw new ServiceError(
        409,
        "warehouse_resources.unbounded",
        "The warehouse hard limit is active. This query has no verified maximum cost.",
        undefined,
        {
          field: "warehouse",
          suggestion:
            "Open a saved result or ask a workspace administrator to review Warehouse resources.",
        },
      );
  };
}
