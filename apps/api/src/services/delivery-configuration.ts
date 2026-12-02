import { createHash } from "node:crypto";
import type { PageCatalog } from "../access/page-catalog.js";
import { connectionOperationDigest } from "./action-send.js";

export interface DeliveryConfiguration {
  project: string;
  digest: string;
  actions: string[];
  channels: string[];
}
export function deliveryDeclaration(
  project: string,
  catalog: Pick<PageCatalog, "actions" | "connections">,
  availableChannels: readonly string[],
): DeliveryConfiguration {
  const actions = catalog.actions
    .flatMap((action) => {
      if (!("connection" in action.target)) return [];
      const digest = connectionOperationDigest(
        catalog.connections,
        action.target,
      );
      if (digest === undefined)
        throw new Error("delivery.configuration_invalid");
      return [
        `${action.name}/${action.target.connection}/${action.target.operation}/${digest}`,
      ];
    })
    .sort();
  const channels = [...availableChannels].sort();
  const digest = createHash("sha256")
    .update(JSON.stringify([project, actions, channels]))
    .digest("hex");
  return { project, digest, actions, channels };
}
