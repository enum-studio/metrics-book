import { getCookie } from "hono/cookie";
import { sessionCookieName } from "../auth/auth.js";
import { Hono } from "hono";
import type { Auth } from "../auth/auth.js";
import { sessionPerson } from "../auth/authenticate.js";
import { served, type Ui } from "../services/ui.js";

export const REPORT_FRAME_POLICY =
  "default-src 'none'; script-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net 'unsafe-inline' 'unsafe-eval'; style-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.googleapis.com 'unsafe-inline'; font-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.gstatic.com data:; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; img-src data: blob:; connect-src data: blob:; frame-src 'none'";

export function reportFramePolicy(origin: URL): string {
  return REPORT_FRAME_POLICY.replace(
    "font-src ",
    `font-src ${origin.origin}/brand/fonts/ `,
  );
}

export function reportFrameRoutes(auth: Auth, ui: Ui) {
  const routes = new Hono();
  // Reports and every custom block of a page load this frame. It is served
  // while either section is, and answers as an unknown path when neither is.
  if (!served(ui, "reports") && !served(ui, "pages")) return routes;
  routes.get("/report-frame", async (c) => {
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
    return c.html("<!doctype html><title>Report</title>", 200, {
      "Content-Security-Policy": reportFramePolicy(auth.baseUrl),
      "X-Frame-Options": "SAMEORIGIN",
    });
  });
  return routes;
}
