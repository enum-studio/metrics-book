import { Hono } from "hono";
import { TrieRouter } from "hono/router/trie-router";
import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { Logger } from "../log.js";
import type { PageExports } from "../services/page-exports.js";
import type { PageRead } from "../services/page-read.js";
import type { createPageService } from "../services/pages.js";
import { pageExportRoutes } from "./page-exports.js";
import { pageRoutes } from "./pages.js";
import type { RestEnv } from "./validation.js";

// A page path whose later segment starts with the word its route ends in: the
// router must not stop the path at that segment ("guides" of
// guides/reading-a-metric-name) and then find no route.
const PATHS = [
  "guides/reading-a-metric-name",
  "finance/exports-by-market",
  "sales/read/export/read-me",
  "management/profit/by-market",
  "overview",
];

const principal = {
  kind: "person",
  id: "person-1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
} as unknown as Principal;
const authenticate: Authenticate = () => Promise.resolve(principal);
const resource = {} as Resource;
const read = {
  start: (_: Principal, path: string) =>
    Promise.resolve({ plan: { queries: [], refused: [], path } }),
} as unknown as PageRead;
const exports = {
  export: (_: Principal, path: string) =>
    Promise.resolve({ format: "present", page: path }),
} as unknown as PageExports;

/** The api's mounts: the page preview route's greedy pattern, then exports and pages. */
function app(router?: TrieRouter<never>) {
  const target = new Hono<RestEnv>(router ? { router } : {});
  target.get("/api/v1/pages/:path{.+}/preview", (c) =>
    c.json({ preview: c.req.param("path") }),
  );
  target.route("/api/v1", pageExportRoutes(authenticate, resource, exports));
  target.route(
    "/api/v1",
    pageRoutes(
      authenticate,
      resource,
      {} as ReturnType<typeof createPageService>,
      read,
      {} as Logger,
    ),
  );
  return target;
}

describe.each([
  ["the api's own router", () => app()],
  ["the trie router", () => app(new TrieRouter())],
])("page routes under %s", (_, target) => {
  it.each(PATHS)("plans the read of %s", async (path) => {
    const answer = await target().request(`/api/v1/pages/${path}/read`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ plan: true }),
    });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ queries: [], refused: [], path });
  });

  it.each(PATHS)("exports %s", async (path) => {
    const answer = await target().request(`/api/v1/pages/${path}/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "present" }),
    });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ format: "present", page: path });
  });
});
