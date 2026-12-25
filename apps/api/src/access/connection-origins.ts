import { publicOrigin, readOverrides } from "./app-origins.js";
import type { PageCatalog } from "./page-catalog.js";

/**
 * A connection of the catalog as this deployment sends for it. `origin` stays the
 * file's: an operation's digest is over it, and `deployed_origin` is folded into what
 * a queued send is bound to (services/action-send.ts).
 */
export type DeployedConnection = PageCatalog["connections"][number] & {
  deployed_origin?: string;
};

/**
 * Whether an allowed operation could reach the token address once the connection is
 * sent to `origin`. Only an address on another host than the file's origin counts: one
 * on the file's own moves along. The sender's twin is `moved_sign_in`
 * (apps/cli/src/metrics_book/project/connection_sign_in.py).
 */
function reachesToken(
  { auth, allow, origin: declared }: PageCatalog["connections"][number],
  origin: string,
): boolean {
  const exchange =
    auth?.client_credentials ??
    (auth?.jwt === undefined ? auth?.refresh_token : auth.jwt.exchange);
  if (exchange === undefined || origin === declared) return false;
  const token = new URL(exchange.url);
  if (token.hostname === new URL(declared).hostname) return false;
  if (token.hostname !== new URL(origin).hostname) return false;
  // A secret URL's path is unknown, so nothing here can tell the two apart.
  if (auth?.url !== undefined) return true;
  const bare = (path: string) => path.replace(/\/+$/u, "").toLowerCase();
  const path = bare(token.pathname);
  return allow.some((entry) => {
    // A field's %2F is a slash to many servers, so it may span segments.
    const parts = bare(entry.path ?? "")
      .split(/\{[a-z][a-z0-9_]*\}/u)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    return new RegExp(`^(?:${parts.join(".+")})$`, "u").test(path);
  });
}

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
  // One left out would be sent to the file's origin, which is production's.
  const [missing] = connections
    .map(({ name }) => name)
    .filter((name) => !overrides.has(name))
    .sort();
  if (overrides.size > 0 && missing !== undefined)
    throw new Error(
      `CONNECTION_ORIGINS: ${missing} is missing: once set it names every connection of connections/; write the origin of connections/${missing}.yml to send there on purpose`,
    );
  return connections.map((connection) => {
    const origin = overrides.get(connection.name);
    if (origin !== undefined && reachesToken(connection, origin))
      throw new Error(
        `CONNECTION_ORIGINS: ${connection.name} is on the host of its token address, where an allowed operation could reach it`,
      );
    return origin === undefined
      ? connection
      : { ...connection, deployed_origin: origin };
  });
}
