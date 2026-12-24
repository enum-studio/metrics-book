import { publicOrigin, readOverrides } from "./app-origins.js";
import type { PageCatalog } from "./page-catalog.js";

/**
 * A connection of the catalog as this deployment sends for it. `origin` stays the
 * file's: a queued send's digest is over it (services/action-send.ts), so a send
 * matches in every deployment.
 */
export type DeployedConnection = PageCatalog["connections"][number] & {
  deployed_origin?: string;
};

/**
 * The project's connections with the origins CONNECTION_ORIGINS gives them. The api
 * sends nothing: it refuses the start on a bad value and shows the host in use. The
 * sender reads the variable itself, by the same rules
 * (apps/cli/src/metrics_book/project/connection_origins.py).
 */
export function deployedConnections(
  connections: PageCatalog["connections"],
  value: string,
): DeployedConnection[] {
  const overrides = readOverrides(
    value,
    new Set(connections.map(({ name }) => name)),
    {
      variable: "CONNECTION_ORIGINS",
      unknown: "names a connection that connections/ does not declare",
      example: "shop=https://shop.staging.example.com",
    },
  );
  for (const [name, origin] of overrides)
    if (!publicOrigin(origin))
      throw new Error(
        `CONNECTION_ORIGINS: ${name} must be https and a public host name on the default port, with nothing after it`,
      );
  return connections.map((connection) => {
    const origin = overrides.get(connection.name);
    return origin === undefined
      ? connection
      : { ...connection, deployed_origin: origin };
  });
}
