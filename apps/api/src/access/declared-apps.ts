import { APP_SCOPE_CEILING } from "../auth/client-ids.js";

/** One app of access/apps.yml: a frontend of the project's own that acts as the person signed in. */
export type AppDeclaration = {
  name: string;
  redirect_uris: string[];
  origins?: string[];
  scopes: string[];
};

export const APPS = "access/apps.yml";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * The origin as a browser sends it in an Origin header, or null when the value
 * is no origin: URL's own serialization, which lowercases the host and drops
 * the scheme's default port.
 */
export function bareOrigin(value: string): string | null {
  const url = URL.parse(value);
  if (url === null || !["http:", "https:"].includes(url.protocol)) return null;
  return url.origin;
}

function secure(url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))
  );
}

/**
 * Refuses what mb check refuses (apps/cli/src/metrics_book/project/apps.py),
 * so a project that skipped it does not start with an unsafe app, and what
 * only the deployment knows: an origin or redirect URI on the api's own
 * origin, which would let the app's code run as our own pages do. Each
 * problem names the file and the key, never more of the value than mb check
 * shows.
 */
export function checkApps(
  declarations: readonly AppDeclaration[],
  ownOrigin?: string,
): void {
  for (const [index, app] of declarations.entries()) {
    const at = `${APPS}: apps[${String(index)}]`;
    const first = declarations.findIndex((other) => other.name === app.name);
    if (first < index)
      throw new Error(
        `${at}.name: apps[${String(first)}] already declares this name (apps.name_repeated)`,
      );
    const urls = [
      ...app.redirect_uris.map((uri, entry) => ({
        where: `${at}.redirect_uris[${String(entry)}]`,
        value: uri,
        origin: false,
      })),
      ...(app.origins ?? []).map((origin, entry) => ({
        where: `${at}.origins[${String(entry)}]`,
        value: origin,
        origin: true,
      })),
    ];
    for (const { where, value, origin } of urls) {
      if (value.includes("*"))
        throw new Error(`${where}: no wildcard (apps.wildcard)`);
      const url = URL.parse(value);
      if (url === null || !secure(url))
        throw new Error(
          `${where}: https, or http://localhost and http://127.0.0.1 (apps.not_https)`,
        );
      if (origin && (bareOrigin(value) !== value || url.username !== ""))
        throw new Error(
          `${where}: scheme, host and port only, as a browser sends it (apps.origin_not_bare)`,
        );
      if (
        !origin &&
        (url.hostname === "" ||
          value.includes("#") ||
          url.username !== "" ||
          url.password !== "")
      )
        throw new Error(
          `${where}: an absolute URL with a host, no user info or #fragment (apps.redirect_invalid)`,
        );
      if (ownOrigin !== undefined && url.origin === ownOrigin)
        throw new Error(
          `${where}: is this stack's own origin, PUBLIC_BASE_URL; an app is served from an origin of its own (apps.own_origin)`,
        );
    }
    for (const [entry, scope] of app.scopes.entries())
      if (!APP_SCOPE_CEILING.includes(scope))
        throw new Error(
          `${at}.scopes[${String(entry)}]: an app reads only, with ${APP_SCOPE_CEILING.join(", ")} (apps.scope_not_allowed)`,
        );
  }
}
