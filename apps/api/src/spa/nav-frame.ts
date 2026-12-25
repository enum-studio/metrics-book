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
import { navPolicy } from "./nav-frame-policy.js";

const LOOK = z.object({
  kit: z.object({ fonts: z.array(z.object({ href: z.string() })) }),
});

/** The addresses of the brand's fonts. */
function fontHrefs(brand: Brand): string[] {
  const json = brand.files.get("brand.json");
  if (json === undefined) return [];
  const read = LOOK.safeParse(
    JSON.parse(Buffer.from(json.body).toString("utf8")),
  );
  return read.success ? read.data.kit.fonts.map(({ href }) => href) : [];
}

export function navFramePolicy(origin: URL, brand: Brand): string {
  return navPolicy(origin.origin, fontHrefs(brand));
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
