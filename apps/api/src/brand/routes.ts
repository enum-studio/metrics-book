import { createHash } from "node:crypto";
import { Hono } from "hono";
import { ACCESS_CSS } from "./access-css.js";
import type { Brand } from "./load.js";
import {
  ACCESS_STYLESHEET,
  BRAND_FILE_TYPES,
  BRAND_PREFIX,
  CSS,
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
 */
const FONT_HEADERS = {
  "Cache-Control": "no-cache",
  "Access-Control-Allow-Origin": "null",
};

/**
 * One route for each name in the map, whether or not the project has the file,
 * so the public-paths list and the route table agree whatever is baked. A name
 * the project lacks is a 404. No route takes a parameter: nothing a request
 * says reaches a file system. The access pages' stylesheet is the core's, so it
 * answers from the code whatever the project has.
 */
export function brandRoutes(brand: Brand): Hono {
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
    const headers = {
      ...FILE_HEADERS,
      ...(name.startsWith("fonts/") && FONT_HEADERS),
      ETag: etag,
    };
    routes.get(`${BRAND_PREFIX}${name}`, (c) => {
      if (file === undefined) return c.json({ error: "not_found" }, 404);
      if (c.req.header("if-none-match") === etag)
        return c.body(null, 304, headers);
      return c.body(file.body, 200, {
        ...headers,
        "Content-Type": file.type,
      });
    });
  }
  routes.get(`${BRAND_PREFIX}${ACCESS_STYLESHEET}`, (c) =>
    c.body(ACCESS_CSS, 200, { ...FILE_HEADERS, "Content-Type": CSS }),
  );
  return routes;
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
