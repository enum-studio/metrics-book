import { Hono } from "hono";
import { expect, it } from "vitest";
import { AUTH_BASE_PATH } from "../auth/routes.js";
import { compression } from "./compression.js";

// Better Auth's answers carry session tokens beside text a sign-in form
// sends: compressed, their length could leak the token (BREACH). However
// large, no answer under /api/auth is ever compressed.

const LARGE = { token: "s".repeat(64), user: { name: "n".repeat(4096) } };

it.each([
  AUTH_BASE_PATH,
  `${AUTH_BASE_PATH}/get-session`,
  `${AUTH_BASE_PATH}/sign-in/email`,
  `${AUTH_BASE_PATH}/oauth2/token`,
])("never compresses %s", async (path) => {
  const routes = new Hono();
  routes.use(compression());
  routes.all("*", (c) => c.json(LARGE));
  for (const method of ["GET", "POST"]) {
    const response = await routes.request(path, {
      method,
      headers: { "accept-encoding": "br, gzip, deflate" },
    });
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.json()).toEqual(LARGE);
  }
});

it("still compresses a path that only begins with the same letters", async () => {
  const routes = new Hono();
  routes.use(compression());
  routes.all("*", (c) => c.json(LARGE));
  const response = await routes.request(`${AUTH_BASE_PATH}orize`, {
    headers: { "accept-encoding": "gzip" },
  });
  expect(response.headers.get("content-encoding")).toBe("gzip");
});

// A data answer is its reader's secret, beside the filters a request names.
// Another site's page can make a signed-in browser send a request with its
// cookie (a top-level navigation reaches any GET); that answer's size must
// not move with what it holds, so it is never compressed.
it.each([
  ["GET", "cross-site", undefined, null],
  ["GET", "same-site", undefined, null],
  ["POST", "cross-site", undefined, null],
  ["POST", "none", undefined, null],
  ["GET", "", undefined, null],
  ["GET", "same-origin", undefined, "br"],
  ["POST", "same-origin", undefined, "br"],
  ["GET", "none", undefined, "br"],
  ["GET", undefined, undefined, "br"],
  // A bearer credential is sent only by its own client, never by another
  // site's page: a declared app's page sends cross-site with its own token.
  ["GET", "cross-site", "Bearer token", "br"],
] as const)(
  "a %s with Sec-Fetch-Site %s and authorization %s is sent with coding %s",
  async (method, site, authorization, coding) => {
    const routes = new Hono();
    routes.use(compression());
    routes.all("*", (c) => c.json(LARGE));
    const response = await routes.request("/api/v1/alerts?rules=a", {
      method,
      headers: {
        "accept-encoding": "br, gzip",
        cookie: "session=s",
        ...(site === undefined ? {} : { "sec-fetch-site": site }),
        ...(authorization === undefined ? {} : { authorization }),
      },
    });
    expect(response.headers.get("content-encoding")).toBe(coding);
  },
);
