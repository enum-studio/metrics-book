import type { Principal } from "../access/principal.js";
import type { Authorizer, AccessResource } from "../access/authorize.js";
import type { DatasetCatalog } from "./query.js";

/** Team membership exposes the rule's existence, never hidden metric metadata. */
export async function describedAlertDatasets(
  principal: Principal,
  metrics: string[],
  datasets: DatasetCatalog,
  authorizer: Authorizer,
) {
  const resources: AccessResource[] = [];
  for (const id of new Set(metrics.map((metric) => metric.split(".")[0]))) {
    if (!id || !datasets.names().includes(id)) continue;
    const attr = await datasets.attributes(id);
    if (attr) resources.push({ kind: "dataset", id, attr });
  }
  const allowed = await authorizer.authorize(principal, "describe", resources);
  return new Set(
    resources
      .filter((_, index) => allowed[index])
      .map((resource) => resource.id),
  );
}
