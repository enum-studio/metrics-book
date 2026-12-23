/**
 * The constant document a project's own navigation script runs in
 * (docs/specs/2026-12-23-parts-and-templates.md, D4). Its policy is tighter than
 * a report's: no script from a CDN, no eval, no data call and no frame.
 */
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import type { Auth } from "../auth/auth.js";
import { sessionCookieName } from "../auth/auth.js";
import { sessionPerson } from "../auth/authenticate.js";
import type { Brand } from "../brand/load.js";

/**
 * The stylesheet `mb brand` pins for a fontsource face: one package at one
 * version (web/src/pages/blocks/custom/look.ts holds the frame to the same).
 */
const PINNED_FONT =
  /^(https:\/\/cdn\.jsdelivr\.net\/npm\/@fontsource(?:-variable)?\/[a-z0-9]+(?:-[a-z0-9]+)*@\d+\.\d+\.\d+\/)index\.css$/;

const LOOK = z.object({
  kit: z.object({ fonts: z.array(z.object({ href: z.string() })) }),
});

/**
 * The folder of each font the brand pins, slash and all. jsDelivr publishes what
 * each package is asked for, so naming the host would let a drawing write to a
 * package of its author's.
 */
export function pinnedFontFolders(brand: Brand): string[] {
  const json = brand.files.get("brand.json");
  if (json === undefined) return [];
  const read = LOOK.safeParse(
    JSON.parse(Buffer.from(json.body).toString("utf8")),
  );
  if (!read.success) return [];
  return [
    ...new Set(
      read.data.kit.fonts.flatMap(
        ({ href }) => PINNED_FONT.exec(href)?.[1] ?? [],
      ),
    ),
  ];
}

export function navFramePolicy(origin: URL, brand: Brand): string {
  const pinned = pinnedFontFolders(brand);
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    ["style-src", "'unsafe-inline'", ...pinned].join(" "),
    ["font-src", `${origin.origin}/brand/fonts/`, "data:", ...pinned].join(" "),
    "img-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** What every navigation frame loads: the host writes the drawing into it. */
export const NAV_FRAME_DOCUMENT = "<!doctype html><title>Navigation</title>";

export function navFrameRoutes(auth: Auth, brand: Brand) {
  const routes = new Hono();
  const policy = navFramePolicy(auth.baseUrl, brand);
  routes.get("/nav-frame", async (c) => {
    c.header("Cache-Control", "no-store");
    const anonymous =
      auth.anonymous !== null &&
      c.req.header("authorization") === undefined &&
      getCookie(c, sessionCookieName(auth)) === undefined;
    if (!anonymous) {
      const person = await sessionPerson(auth, c.req.raw.headers);
      if (person === null) return c.json({ error: "unauthorized" }, 401);
      if (person === "removed") return c.json({ error: "forbidden" }, 403);
    }
    return c.html(NAV_FRAME_DOCUMENT, 200, {
      "Content-Security-Policy": policy,
      "X-Frame-Options": "SAMEORIGIN",
    });
  });
  return routes;
}
