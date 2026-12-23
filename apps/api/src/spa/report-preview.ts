import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { decodeJwt } from "jose";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { ROLE_CLAIM } from "../auth/service-accounts.js";
import { NAV_FRAME_DOCUMENT } from "./nav-frame.js";
import { type Spa, SVG_POLICY } from "./spa.js";

export function loadReportPreview(folder: string, entry = "preview.html"): Spa {
  const plain = (path: string, directory = false) => {
    const stat = lstatSync(path);
    if (directory ? !stat.isDirectory() : !stat.isFile())
      throw new Error(
        `Preview build is not a plain ${directory ? "directory" : "file"}: ${path}`,
      );
  };
  plain(folder, true);
  const index = join(folder, entry);
  plain(index);
  const directory = join(folder, "assets");
  plain(directory, true);
  const assets = new Map<
    string,
    { body: Uint8Array<ArrayBuffer>; type: string }
  >();
  for (const name of readdirSync(directory)) {
    const extension = /-[A-Za-z0-9_-]{8,}\.(js|css|woff2)$/.exec(name)?.[1];
    if (!extension) throw new Error(`Unexpected preview asset: ${name}`);
    const path = join(directory, name);
    plain(path);
    assets.set(name, {
      body: new Uint8Array(readFileSync(path)),
      type:
        extension === "js"
          ? "text/javascript; charset=utf-8"
          : extension === "css"
            ? "text/css; charset=utf-8"
            : "font/woff2",
    });
  }
  return { index: new Uint8Array(readFileSync(index)), assets };
}

export function reportPreviewHostRoutes(
  authenticate: Authenticate,
  resource: Resource,
  spa: Spa,
  framePolicy: string,
  pageSpa?: Spa,
  /** The app's own build and the navigation frame's policy, for mb shell preview. */
  app?: { spa: Spa; navPolicy: string },
) {
  const routes = new Hono();
  const credential = async (c: Context) => {
    c.header("Cache-Control", "no-store");
    const authorization = c.req.header("authorization");
    if (!authorization || !/^Bearer \S+$/i.test(authorization))
      return c.json({ error: "unauthorized" }, 401);
    const principal = await authenticate(c, resource);
    if (
      principal.page_export !== undefined &&
      (c.req.path.startsWith("/page-preview") ||
        c.req.path === "/report-preview-frame")
    )
      return null;
    if (
      principal.kind !== "service_account" ||
      principal.id !== "report_preview" ||
      principal.connection?.kind !== "key_pair" ||
      principal.roles.length !== 1
    )
      return c.json({ error: "forbidden" }, 403);
    // Decode only after authenticate verified the signature, audience and live key.
    const claims = decodeJwt(authorization.slice(7));
    if (claims[ROLE_CLAIM] !== principal.roles[0])
      return c.json({ error: "forbidden" }, 403);
    return null;
  };
  for (const [path, build] of [
    ["/report-preview", spa],
    ["/page-preview", pageSpa],
    // The app as people load it, static files alone, so mb shell preview draws
    // its front page. The screens and their assets take a person's session only.
    ["/app-preview", app?.spa],
  ] as const) {
    routes.get(path, async (c) => {
      const refused = await credential(c);
      if (refused) return refused;
      return build?.index == null
        ? c.json({ error: "not_found" }, 404)
        : c.body(build.index, 200, {
            "Content-Type": "text/html; charset=utf-8",
          });
    });
    routes.get(`${path}/assets/*`, async (c) => {
      const refused = await credential(c);
      if (refused) return refused;
      const file = build?.assets.get(
        c.req.path.slice(`${path}/assets/`.length),
      );
      return file === undefined
        ? c.json({ error: "not_found" }, 404)
        : c.body(file.body, 200, {
            "Content-Type": file.type,
            ...(file.type === "image/svg+xml" && {
              "Content-Security-Policy": SVG_POLICY,
            }),
          });
    });
  }
  // The kit specimen (design kit, K7): the page preview's build at its own
  // path, which draws every kit component with fixed text and reads no data.
  // Its assets stay under /page-preview/assets/, the build's base.
  routes.get("/kit-preview", async (c) => {
    const refused = await credential(c);
    if (refused) return refused;
    return pageSpa?.index == null
      ? c.json({ error: "not_found" }, 404)
      : c.body(pageSpa.index, 200, {
          "Content-Type": "text/html; charset=utf-8",
        });
  });
  routes.get("/report-preview-frame", async (c) => {
    const refused = await credential(c);
    if (refused) return refused;
    return c.html("<!doctype html><title>Report</title>", 200, {
      "Content-Security-Policy": framePolicy,
      "X-Frame-Options": "SAMEORIGIN",
    });
  });
  // The same constant document as GET /nav-frame, under the same policy.
  routes.get("/app-preview/nav-frame", async (c) => {
    const refused = await credential(c);
    if (refused) return refused;
    return c.html(NAV_FRAME_DOCUMENT, 200, {
      ...(app !== undefined && { "Content-Security-Policy": app.navPolicy }),
      "X-Frame-Options": "SAMEORIGIN",
    });
  });
  return routes;
}
