import { isLoopback } from "../config.js";
import type { AppDeclaration } from "./declared-apps.js";
import type { ProjectApp } from "./page-catalog.js";

/**
 * The host rules of an app's origin, as `origin_problem` in
 * apps/cli/src/metrics_book/project/syncs.py holds them for apps/<name>.yml:
 * https, a public host name in lowercase and the default port.
 */
const PUBLIC_ORIGIN =
  /^https:\/\/(?=.{4,253}$)(?:(?!xn--)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const PRIVATE_HOST = /\.(?:local|localhost|internal|home|lan)$/u;
/** An app a developer runs beside a stack at localhost. */
const LOCAL_ORIGIN =
  /^http:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.localhost(?::[1-9][0-9]{0,4})?$/u;

/** Only a string that reads as exactly this origin: nothing after the port. */
const exact = (value: string) => URL.parse(value)?.origin === value;

/** https on a public host, the default port and nothing after it. */
export const publicOrigin = (origin: string) =>
  exact(origin) && PUBLIC_ORIGIN.test(origin) && !PRIVATE_HOST.test(origin);

const MAX_BYTES = 8192;
/** Only space and tab: any other whitespace, or a BOM, is refused. */
const trimmed = (value: string) => value.replace(/^[ \t]+|[ \t]+$/gu, "");

/** A variable's name=origin entries, or the entry that cannot be read. */
export function readOverrides(
  value: string,
  known: ReadonlySet<string>,
  words: { variable: string; unknown: string; example: string },
): Map<string, string> {
  const overrides = new Map<string, string>();
  if (Buffer.byteLength(value) > MAX_BYTES)
    throw new Error(`${words.variable}: is over 8 KiB`);
  if (trimmed(value) === "") return overrides;
  for (const [index, entry] of value.split(",").entries()) {
    // Never the entry itself: a pasted address can hold a password.
    const at = `${words.variable}: entry ${String(index + 1)}`;
    const [, name, origin] =
      /^([a-z0-9_]+)=([!-~]+)$/u.exec(trimmed(entry)) ?? [];
    if (name === undefined || origin === undefined)
      throw new Error(
        `${at} must be name=origin, such as ${words.example}, with a comma between two`,
      );
    if (!known.has(name)) throw new Error(`${at} ${words.unknown}`);
    if (overrides.has(name))
      throw new Error(`${at} names ${name} a second time`);
    overrides.set(name, origin);
  }
  return overrides;
}

/**
 * The project's apps at the origins this deployment gives them: APP_ORIGINS
 * where it names one, else the file's. The checks are mb check's own
 * (apps/cli/src/metrics_book/project/app_files.py), so an origin from the
 * environment passes no looser rule, and what only the deployment knows: an
 * app may not be on the api's own host on any port, since a browser sends a
 * host's cookies to every port of it, nor on a declared frontend's origin.
 */
export function deployedApps(
  apps: readonly ProjectApp[],
  value: string,
  publicBaseUrl: URL,
  frontends: Iterable<AppDeclaration>,
): ProjectApp[] {
  const overrides = readOverrides(
    value,
    new Set(apps.map(({ name }) => name)),
    {
      variable: "APP_ORIGINS",
      unknown: "names an app that apps/ does not declare",
      example: "purchasing=https://purchasing.staging.example.com",
    },
  );
  const taken = new Map<string, string>();
  for (const { name, origins = [], redirect_uris } of frontends)
    for (const url of [...origins, ...redirect_uris]) {
      const origin = URL.parse(url)?.origin;
      if (origin !== undefined)
        taken.set(origin, `the frontend ${name} in access/apps.yml`);
    }
  return apps.map((app) => {
    const override = overrides.get(app.name);
    const origin = override ?? app.origin;
    const at =
      override === undefined
        ? `apps/${app.name}.yml: origin`
        : `APP_ORIGINS: ${app.name}`;
    if (URL.parse(origin)?.hostname === publicBaseUrl.hostname)
      throw new Error(
        `${at} is on this stack's own host, PUBLIC_BASE_URL: a browser sends the sign-in cookie to every port of a host, so an app needs another host name`,
      );
    const local = LOCAL_ORIGIN.test(origin) && isLoopback(publicBaseUrl);
    if (!(publicOrigin(origin) || (local && exact(origin))))
      throw new Error(
        `${at} must be https and a public host name on the default port, with nothing after it; http://<name>.localhost:<port> is for a stack whose PUBLIC_BASE_URL is loopback`,
      );
    const holder = taken.get(origin);
    if (holder !== undefined)
      throw new Error(
        `${at} is also the origin of ${holder}: a browser lets pages of one origin read each other, so each needs its own`,
      );
    taken.set(origin, `the app ${app.name}`);
    return override === undefined ? app : { ...app, origin };
  });
}
