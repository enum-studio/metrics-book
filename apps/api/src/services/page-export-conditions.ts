import type { Principal } from "../access/principal.js";
import type { QueryTransforms } from "../semantic/query-input.js";

/**
 * A page export principal reads only the periods its page shows. The query
 * service adds the export's pinned conditions for the dataset to every query
 * it runs for that principal, so no caller can leave them out
 * (docs/security/threat_model.md, page exports). A pinned condition the
 * input already carries is not added twice; it applies either way. Any other
 * principal's input is returned as it came.
 */
export function exportScopedInput(
  principal: Principal,
  dataset: string,
  input: QueryTransforms | undefined,
): QueryTransforms | undefined {
  const scope = principal.page_export;
  if (scope === undefined) return input;
  const transforms = input ?? {
    filters: [],
    conditions: [],
    sorts: [],
    dateDrills: [],
  };
  const carried = new Set(transforms.conditions.map(({ expr }) => expr));
  return {
    ...transforms,
    conditions: [
      ...transforms.conditions,
      ...scope.conditions
        .filter(
          (entry) => entry.dataset === dataset && !carried.has(entry.condition),
        )
        .map((entry) => ({ expr: entry.condition })),
    ],
  };
}
