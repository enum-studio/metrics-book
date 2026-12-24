import { Ajv2020 } from "ajv/dist/2020.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { readAccessFile } from "../access/project-access.js";
import { notificationChannels } from "../services/notification-channels.js";
import { guestActionsOf, servedApps } from "../services/apps.js";
import {
  deliveryDeclaration,
  type DeliveryConfiguration,
} from "../services/delivery-configuration.js";

const projectValidator = new Ajv2020().compile<{ name: string }>({
  type: "object",
  required: ["name"],
  properties: { name: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } },
});
/** The bindings of the actions that take guests, each as deliveryDeclaration writes it. */
export function guestBindings(catalog: PageCatalog): string[] {
  const taking = guestActionsOf(servedApps(catalog), catalog.actions);
  return deliveryDeclaration(
    "guests",
    {
      connections: catalog.connections,
      actions: catalog.actions.filter(({ name }) => taking.has(name)),
    },
    [],
  ).actions;
}

/** Only deployed declarations determine cancellation, never a request's inputs. */
export function deliveryConfiguration(
  root: string,
  catalog: Pick<PageCatalog, "actions" | "connections">,
): DeliveryConfiguration {
  return deliveryDeclaration(
    readAccessFile(root, "stack.yml", projectValidator).name,
    catalog,
    notificationChannels(root),
  );
}
