/*
 * The path of an app as it may stand in an address: the shell's
 * `/apps/{app}{path}` on the way in, and what the app says of itself with
 * `mb.path` on the way back. One rule for both (D11): the path cannot leave the
 * app, however it is written.
 */

/** Longer than any address an app needs, and shorter than a server's limit. */
const MAX_ADDRESS = 2048;

/** Lone percent signs: a server would each read them in its own way. */
const HALF_ESCAPE = /%(?![0-9a-f]{2})/iu;
/** What no written address holds: a browser would encode or drop it. */
const NOT_WRITTEN = /[\p{Cc}\s"<>#]/u;
const CONTROL = /\p{Cc}/u;

/** One round of decoding. The characters that can move a path are all ASCII. */
const decodedOnce = (path: string) =>
  path.replace(/%([0-7][0-9a-f])/giu, (_, code: string) =>
    String.fromCharCode(parseInt(code, 16)),
  );

/** Whether a path, read as it is, steps out of where it starts. */
const leaves = (path: string) =>
  path.includes("//") ||
  path.includes("\\") ||
  CONTROL.test(path) ||
  path.split("/").some((segment) => segment === "." || segment === "..");

/**
 * The path and query to open inside an app, or null when the path could leave
 * the app. It is judged as written and after each round of decoding, since a
 * server or a proxy in front of the app may decode it again: dot segments, `//`,
 * `\` and control characters are refused in every form. The query is data and
 * keeps its own encoding.
 */
export function appAddress(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length > MAX_ADDRESS ||
    !value.startsWith("/") ||
    !value.isWellFormed() ||
    NOT_WRITTEN.test(value) ||
    HALF_ESCAPE.test(value)
  )
    return null;
  const at = value.indexOf("?");
  const path = at === -1 ? value : value.slice(0, at);
  try {
    if (CONTROL.test(decodeURIComponent(path))) return null;
  } catch {
    return null;
  }
  // Each round is shorter than the one before, so this ends.
  for (let read = path; ;) {
    if (leaves(read)) return null;
    const next = decodedOnce(read);
    if (next === read) break;
    read = next;
  }
  // The browser's own reading has the last word: it changes nothing.
  const url = new URL(`http://app.example${value}`);
  return url.host === "app.example" && url.pathname + url.search === value
    ? value
    : null;
}

/** An app's name as `apps/<name>.yml` allows it. */
const NAME = /^\/apps\/([a-z][a-z0-9_]*)(?=[/?]|$)/u;

/**
 * The app an address of ours opens, and the path inside it as written: null for
 * a path that is refused. Undefined when the address opens no app.
 */
export function openedApp(
  written: string,
): { name: string; address: string | null } | undefined {
  const name = NAME.exec(written)?.[1];
  if (name === undefined) return undefined;
  const rest = written.slice(`/apps/${name}`.length);
  return {
    name,
    address: appAddress(rest.startsWith("/") ? rest : `/${rest}`),
  };
}

/** Our own address for a path inside an app: the reverse of `openedApp`. */
export const shellAddress = (name: string, address: string) =>
  `/apps/${name}${address.replace(/^\/(?=\?|$)/u, "")}`;

/** Whether a key in a path could step out of it, however often it is decoded. */
function movesPath(key: string): boolean {
  for (let read = key; ;) {
    if (/^\/|\/$/u.test(read) || leaves(read)) return true;
    const next = decodedOnce(read);
    if (next === read) return false;
    read = next;
  }
}

/**
 * Our address of a path inside an app that holds `{key}`, with the key as one
 * encoded segment, as the api writes it (services/app-work.ts). Null for no
 * key, or one that could leave the path.
 */
export function keyAddress(
  name: string,
  path: string,
  key: string,
): string | null {
  if (key === "" || !key.isWellFormed() || !path.includes("{key}")) return null;
  if (path.split("?")[0]?.includes("{key}") && movesPath(key)) return null;
  const encoded = encodeURIComponent(key).replace(
    /[!'()*]/gu,
    (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const filled = appAddress(path.split("{key}").join(encoded));
  return filled === null ? null : shellAddress(name, filled);
}

/** The hosts a browser reaches on this machine without https. */
const LOCAL = /^(?:localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1|\[::1\])$/u;

/**
 * An app on the developer's own machine: http on a loopback host, which the api
 * allows only where the stack itself is on one.
 */
export function localOrigin(origin: string): boolean {
  const url = URL.parse(origin);
  return url?.protocol === "http:" && LOCAL.test(url.hostname);
}

/**
 * Whether an app may be drawn from this origin. The frame has
 * `allow-same-origin`, and a browser sends a cookie to every port of its host,
 * so an app on our own host would hold the person's session here. The api and
 * `mb check` refuse such an app first; this is the last look before the frame.
 */
export function drawableOrigin(origin: string, own: Location | URL): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return (
    url.origin === origin &&
    url.hostname !== own.hostname &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && LOCAL.test(url.hostname)))
  );
}
