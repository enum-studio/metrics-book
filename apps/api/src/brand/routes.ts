import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import { ACCESS_CSS } from "./access-css.js";
import type { Brand } from "./load.js";
import {
  ACCESS_STYLESHEET,
  BRAND_FILE_TYPES,
  BRAND_PREFIX,
  CSS,
  ROOT_ICONS,
  SIGN_IN_VIDEO,
} from "./paths.js";

/**
 * What a brand file is sent with. An SVG is the project's own file and can
 * carry script, so it runs nothing opened on its own: nothing loads, no script
 * runs and the page is sandboxed. The api's own policy is sent first (the
 * security headers middleware), so this one can only tighten it.
 */
const FILE_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "public, max-age=300",
};

/**
 * A font is named by the project, not by its content, so it is never cached
 * without asking: no-cache makes the browser revalidate with the ETag, and an
 * unchanged font answers 304. The report frame has an opaque (null) origin and
 * loads fonts by CORS. `null` is also the origin of any sandboxed or `data:`
 * document on any site, so this admits no less than `*`; the fonts are public.
 *
 * An app of apps/<name>.yml and a frontend of access/apps.yml draw the
 * project's look on an origin of their own, so a request from exactly a
 * declared one is answered with that origin, never with credentials. Vary
 * keeps a cache from handing one origin's answer to another.
 */
const fontHeaders = (
  origin: string | undefined,
  declared: (origin: string) => boolean,
) => ({
  "Cache-Control": "no-cache",
  "Access-Control-Allow-Origin":
    origin !== undefined && declared(origin) ? origin : "null",
  Vary: "Origin",
});

/**
 * One route for each name in the map, whether or not the project has the file,
 * so the public-paths list and the route table agree whatever is baked. A name
 * the project lacks is a 404. No route takes a parameter: nothing a request
 * says reaches a file system. The favicons answer at the root as well
 * (ROOT_ICONS). The access pages' stylesheet is the core's, so it answers from
 * the code whatever the project has. `declared` says whether an origin is one
 * the project declares for an app or a frontend, whose pages may read the
 * fonts and nothing else here.
 */
export function brandRoutes(
  brand: Brand,
  declared: (origin: string) => boolean = () => false,
): Hono {
  const routes = new Hono();
  for (const name of [
    ...Object.keys(BRAND_FILE_TYPES),
    ...publicFontNames(brand),
  ]) {
    const file = brand.files.get(name);
    const etag =
      file === undefined
        ? ""
        : `"${createHash("sha256").update(file.body).digest("hex")}"`;
    const font = name.startsWith("fonts/");
    const serve = (c: Context) => {
      if (file === undefined) return c.json({ error: "not_found" }, 404);
      const headers = {
        ...FILE_HEADERS,
        ...(font && fontHeaders(c.req.header("origin"), declared)),
        ETag: etag,
      };
      if (c.req.header("if-none-match") === etag)
        return c.body(null, 304, headers);
      if (name === SIGN_IN_VIDEO) {
        // Safari plays a video only from a server that answers ranges.
        const ranged = { ...headers, "Accept-Ranges": "bytes" };
        // A range of another version of the file is answered with all of it.
        const ifRange = c.req.header("if-range");
        const range =
          ifRange === undefined || ifRange === etag
            ? rangeOf(c.req.header("range"), file.body.length)
            : null;
        if (range === "unsatisfiable")
          return c.body(null, 416, {
            ...ranged,
            "Content-Range": `bytes */${String(file.body.length)}`,
          });
        if (range !== null)
          return c.body(file.body.subarray(range.start, range.end + 1), 206, {
            ...ranged,
            "Content-Type": file.type,
            "Content-Range": `bytes ${String(range.start)}-${String(range.end)}/${String(file.body.length)}`,
          });
        return c.body(file.body, 200, { ...ranged, "Content-Type": file.type });
      }
      return c.body(file.body, 200, {
        ...headers,
        "Content-Type": file.type,
      });
    };
    routes.get(`${BRAND_PREFIX}${name}`, serve);
    if (ROOT_ICONS.includes(name)) routes.get(`/${name}`, serve);
  }
  routes.get(`${BRAND_PREFIX}${ACCESS_STYLESHEET}`, (c) =>
    c.body(ACCESS_CSS, 200, { ...FILE_HEADERS, "Content-Type": CSS }),
  );
  return routes;
}

/**
 * The one byte range a Range header asks for, inclusive, within size; null to
 * send the whole file, as for no header, another unit or several ranges, which
 * a server may answer whole (RFC 9110, 14.2); "unsatisfiable" for a range that
 * starts past the end.
 */
export function rangeOf(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const found =
    header === undefined ? null : /^bytes=(\d*)-(\d*)$/.exec(header);
  if (found === null) return null;
  const [, first = "", last = ""] = found;
  if (first === "" && last === "") return null;
  const number = (digits: string) =>
    digits.length > 15 ? Number.MAX_SAFE_INTEGER : Number(digits);
  if (first === "") {
    const suffix = number(last);
    return suffix === 0 || size === 0
      ? "unsatisfiable"
      : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = number(first);
  const end = last === "" ? size - 1 : Math.min(number(last), size - 1);
  if (start >= size) return "unsatisfiable";
  if (end < start) return null;
  return { start, end };
}

export function publicFontNames(brand: Brand): string[] {
  return brand.fontFiles.map((name) => `fonts/${name}`);
}

/** The font paths the gate lets through: what the loader validated and read. */
export function publicFontPaths(brand: Brand): ReadonlySet<string> {
  return new Set(
    publicFontNames(brand).map((name) => `${BRAND_PREFIX}${name}`),
  );
}
