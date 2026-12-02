import metadata from "../../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json" with { type: "json" };

export const resourceUnits = ["bytes", "warehouse_seconds", "none"] as const;
export type ResourceWarehouse = keyof typeof metadata.warehouses;
export const resourceWarehouses = Object.keys(
  metadata.warehouses,
) as ResourceWarehouse[];
export const resourceDefaults = metadata.defaults;
export const resourceLimits = metadata.limits;
export const maximumResourceUnits = metadata.maximum_units;

export function warehouseResourceMetadata(warehouse: ResourceWarehouse) {
  const descriptor = metadata.warehouses[warehouse];
  const unit = resourceUnits.find((unit) => unit === descriptor.unit);
  if (unit === undefined) throw new Error("Invalid warehouse ledger unit");
  return { ...descriptor, unit };
}

export function warehouseIsMetered(warehouse: ResourceWarehouse): boolean {
  return warehouseResourceMetadata(warehouse).unit !== "none";
}
