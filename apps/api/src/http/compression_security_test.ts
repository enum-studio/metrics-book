import { Hono } from "hono";
import { expect, it } from "vitest";
import type { AppEnv } from "../app.js";
import { AUTH_BASE_PATH } from "../auth/routes.js";
import { markOpenedHere } from "../spa/spa.js";
import { compression, OPENED_HERE } from "./compression.js";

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
// cookie (a top-level navigation reaches any GET), or open a screen whose
// address names the filters the app then reads. Such an answer's size must
// not move with what it holds, so it is never compressed.
type Case = {
  method?: "GET" | "POST";
  site?: string;
  mode?: string;
  openedHere?: boolean;
  authorization?: string;
  cookie?: boolean;
  anonymous?: boolean;
  coding: "br" | null;
};
it.each<[string, Case]>([
  [
    "a cross-site navigation",
    { site: "cross-site", mode: "navigate", coding: null },
  ],
  [
    "a same-site navigation",
    { site: "same-site", mode: "navigate", coding: null },
  ],
  [
    "a cross-site fetch claiming opened-here",
    { site: "cross-site", mode: "cors", openedHere: true, coding: null },
  ],
  [
    "a cross-site POST",
    { method: "POST", site: "cross-site", mode: "no-cors", coding: null },
  ],
  [
    "a POST that says none",
    { method: "POST", site: "none", mode: "navigate", coding: null },
  ],
  ["an empty Sec-Fetch-Site", { site: "", mode: "navigate", coding: null }],
  // A document another site opened sends same-origin reads without the mark.
  [
    "a same-origin fetch from an unmarked document",
    { site: "same-origin", mode: "cors", coding: null },
  ],
  [
    "a same-origin POST from an unmarked document",
    { method: "POST", site: "same-origin", mode: "cors", coding: null },
  ],
  [
    "a GET that says none, not a navigation",
    { site: "none", mode: "no-cors", coding: null },
  ],
  [
    "a same-origin fetch from a marked document",
    { site: "same-origin", mode: "cors", openedHere: true, coding: "br" },
  ],
  [
    "a same-origin POST from a marked document",
    {
      method: "POST",
      site: "same-origin",
      mode: "cors",
      openedHere: true,
      coding: "br",
    },
  ],
  [
    "a person's own navigation",
    { site: "none", mode: "navigate", coding: "br" },
  ],
  [
    "a same-origin navigation",
    { site: "same-origin", mode: "navigate", coding: "br" },
  ],
  ["a client that is no browser", { coding: "br" }],
  // A bearer credential is sent only by its own client, never by another
  // site's page: a declared app's page sends cross-site with its own token.
  [
    "a cross-site bearer",
    {
      site: "cross-site",
      mode: "cors",
      authorization: "Bearer token",
      coding: "br",
    },
  ],
  // Without the reader's credential there is no secret of theirs to find.
  [
    "a cross-site request with no cookie",
    { site: "cross-site", mode: "navigate", cookie: false, coding: "br" },
  ],
  [
    "a cross-site anonymous visitor",
    { site: "cross-site", mode: "navigate", anonymous: true, coding: "br" },
  ],
])("compresses %s: %o", async (_name, test) => {
  const routes = new Hono<AppEnv>();
  routes.use(compression());
  routes.use(async (c, next) => {
    if (test.anonymous === true)
      c.set("principal", {
        kind: "anonymous",
      } as AppEnv["Variables"]["principal"]);
    await next();
  });
  routes.all("*", (c) => c.json(LARGE));
  const response = await routes.request("/api/v1/alerts?rules=a", {
    method: test.method ?? "GET",
    headers: {
      "accept-encoding": "br, gzip",
      ...(test.cookie === false ? {} : { cookie: "session=s" }),
      ...(test.site === undefined ? {} : { "sec-fetch-site": test.site }),
      ...(test.mode === undefined ? {} : { "sec-fetch-mode": test.mode }),
      ...(test.openedHere === true ? { [OPENED_HERE]: "1" } : {}),
      ...(test.authorization === undefined
        ? {}
        : { authorization: test.authorization }),
    },
  });
  expect(response.headers.get("content-encoding")).toBe(test.coding);
});

it.each([
  // A client that sends no Sec-Fetch-Site is no browser, compressed anyway.
  [undefined, false],
  ["none", true],
  ["same-origin", true],
  ["NONE", true],
  ["cross-site", false],
  ["same-site", false],
  ["", false],
])(
  "marks a screen opened with Sec-Fetch-Site %s as opened here: %s",
  (site, marked) => {
    const index = new TextEncoder().encode(
      '<!doctype html><html lang="en"><body></body></html>',
    );
    const html = new TextDecoder().decode(markOpenedHere(index, site));
    expect(html.includes("<html data-opened-here ")).toBe(marked);
  },
);
