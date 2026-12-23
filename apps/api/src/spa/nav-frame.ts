/**
 * The constant document a project's own navigation script runs in
 * (docs/specs/2026-12-23-parts-and-templates.md, D4). Its policy is tighter than
 * a report's: no script from a CDN, no eval, no data call and no frame.
 */
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Auth } from "../auth/auth.js";
import { sessionCookieName } from "../auth/auth.js";
import { sessionPerson } from "../auth/authenticate.js";

export const NAV_FRAME_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src https://cdn.jsdelivr.net 'unsafe-inline'; font-src https://cdn.jsdelivr.net data:; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

export function navFramePolicy(origin: URL): string {
  return NAV_FRAME_POLICY.replace(
    "font-src ",
    `font-src ${origin.origin}/brand/fonts/ `,
  );
}

export function navFrameRoutes(auth: Auth) {
  const routes = new Hono();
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
    return c.html("<!doctype html><title>Navigation</title>", 200, {
      "Content-Security-Policy": navFramePolicy(auth.baseUrl),
      "X-Frame-Options": "SAMEORIGIN",
    });
  });
  return routes;
}
