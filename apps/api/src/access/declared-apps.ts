import { APP_SCOPE_CEILING } from "../auth/client-ids.js";

/** One app of access/apps.yml: a frontend of the project's own that acts as the person signed in. */
export type AppDeclaration = {
  name: string;
  redirect_uris: string[];
  origins?: string[];
  scopes: string[];
  /** A person uses it themselves, so it is no assistant (assistantOf in action-question.ts). */
  used_directly?: boolean;
};

/** The declared apps that a person uses directly, by name. */
export const directApps = (
  apps: ReadonlyMap<string, AppDeclaration>,
): ReadonlySet<string> =>
  new Set(
    [...apps.values()].flatMap(({ name, used_directly }) =>
      used_directly === true ? [name] : [],
    ),
  );

export const APPS = "access/apps.yml";
/**
 * The loopback hosts plain http may name, on any port, as URL reads them
 * (`hostname` keeps the brackets of `[::1]`). Loopback means these three
 * everywhere: LOCAL_HOSTS in apps/cli/src/metrics_book/project/apps.py (mb
 * check) and LOOPBACK in packages/client/src/index.ts (createApi) hold the
 * same list, and declared-apps.test.ts keeps the three equal.
 */
export const LOCAL_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
]);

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
 * origin, which would let the app's code run as our own pages do, and plain
 * http on a loopback host while the stack itself is served over https, where
 * any program on a person's machine could take the code or call with CORS.
 *
 * A redirect URI or origin is taken exactly as written: one that parses to
 * anything else (a backslash, a missing //, a host in Unicode or in capitals)
 * is refused, so it goes where a reviewer reads it going. Each problem names
 * the file and the key, never more of the value than mb check shows.
 */
export function checkApps(
  declarations: readonly AppDeclaration[],
  publicBaseUrl?: URL,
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
          `${where}: https, or http://localhost, http://127.0.0.1 and http://[::1] (apps.not_https)`,
        );
      if (url.protocol === "http:" && publicBaseUrl?.protocol === "https:")
        throw new Error(
          `${where}: https, since PUBLIC_BASE_URL is https; http://localhost, http://127.0.0.1 and http://[::1] are for a stack served over http (apps.not_https)`,
        );
      // URL's own serialization lowercases the host, encodes it as punycode
      // and drops the scheme's default port: an origin is exactly that.
      if (origin && (url.origin !== value || url.username !== ""))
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
      if (!origin && url.href !== value)
        throw new Error(
          `${where}: written exactly as it parses, with a lowercase ASCII host and a path (apps.redirect_invalid)`,
        );
      if (publicBaseUrl !== undefined && url.origin === publicBaseUrl.origin)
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
