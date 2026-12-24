import { grantAccess } from "../../test/database-grants.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessWith } from "../../test/access.js";
import type { AssignmentRule } from "../access/project-access.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuth, sessionCookieName } from "../auth/auth.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { authorizeReturn, signInLanding } from "../auth/sign-in-page.js";
import { DEFAULT_UI, SECTIONS, type Section, type Ui } from "../services/ui.js";
import {
  isScreenPath,
  landingPath,
  loadSpa,
  servedPaths,
  SPA_PATHS,
  SPA_SECTION_OF,
} from "./spa.js";

const INDEX = `<!doctype html><script type="module" src="/assets/index-a1b2c3d4.js"></script>`;
const SCRIPT = "console.log('the app');";

/** A folder as vite build writes it: index.html and its hashed assets. */
function built(extra: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), "mb-spa-"));
  mkdirSync(join(folder, "assets"));
  const files: Record<string, string> = {
    "index.html": INDEX,
    "assets/index-a1b2c3d4.js": SCRIPT,
    "assets/index-b2c3d4e5.css": "body { margin: 0; }",
    "assets/inter-c3d4e5f6.woff2": "wOF2",
    "assets/logo-d4e5_f6-7.svg": "<svg/>",
    ...extra,
  };
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(folder, name), body);
  // The compressed copies the build writes beside its script.
  writeFileSync(
    join(folder, "assets/index-a1b2c3d4.js.br"),
    brotliCompressSync(SCRIPT),
  );
  writeFileSync(join(folder, "assets/index-a1b2c3d4.js.gz"), gzipSync(SCRIPT));
  writeFileSync(
    join(folder, "assets/logo-d4e5_f6-7.svg.br"),
    brotliCompressSync(files["assets/logo-d4e5_f6-7.svg"] ?? ""),
  );
  return folder;
}

const EMAIL = `reader-${randomUUID()}@spa.example.com`;
/** The rules, which a test changes as access/assignments.yml would be. */
const assignments: AssignmentRule[] = [{ email: EMAIL, roles: ["viewer"] }];
const access = { ...accessWith(), assignments };
const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => pool.end());
const auth = createAuth({
  authorizer: createAuthorizer(cerbosUrl()),
  audit: signInAudit,
  pool,
  deadlinePool: pool,
  rateLimitPool: pool,
  baseUrl: new URL("http://localhost:3000"),
  secret: "a-test-secret-of-at-least-32-characters",
  devSignIn: true,
  trustedProxies: [],
  logger,
  access,
  providers: {},
});
const deps = { pool, gitSha: "3b5aa24", logger, auth };
const app = createApp({ ...deps, spa: loadSpa(built()) });

/** A session for the person, through the dev sign-in: its cookie as a browser sends it. */
async function signInAs(email: string): Promise<string> {
  await grantAccess(assignments);
  const response = await app.request("/api/auth/dev/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
}

let cookie = "";
beforeAll(async () => {
  cookie = await signInAs(EMAIL);
});

const signedIn = (path: string) => app.request(path, { headers: { cookie } });

/** A sample address for each route of the SPA's table (docs/specs/2026-10-30-phase-8-screens.md). */
const SCREENS = [
  "/",
  "/catalog",
  "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat",
  "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=12m",
  "/catalog/datasets/ecommerce_sales",
  "/catalog/lineage/stg_orders?up=2&level=columns",
  "/catalog/terms",
  "/catalog/terms/attribution",
  "/search?q=net%20sales",
  "/inbox",
  "/requests/0a1b2c3d-0000-4000-8000-000000000003",
  "/sent?show=everyone",
  "/goals",
  "/saved",
  "/saved?folder=0a1b2c3d-0000-4000-8000-000000000001",
  "/questions",
  "/questions?tab=asked",
  "/questions/0a1b2c3d-0000-4000-8000-000000000002",
  "/reports",
  "/reports/executive/flash",
  // A link with filters, as one reader shares it with another.
  "/pages/sales/overview?country=%5B%22DK%22%5D&period=last_month",
  "/apps/purchasing",
  "/apps/purchasing/orders/PO-1?tab=lines",
  "/book",
  "/book/areas/sales",
  "/guides",
  "/settings/connections",
  "/admin/people",
  "/admin/access",
  "/admin/ops?range=7d&q=failed",
  "/admin/usage?range=90d",
];

describe("the SPA the api serves", () => {
  it.each(SCREENS)(
    "sends %s nothing but 401 without a session",
    async (path) => {
      expect((await app.request(path)).status).toBe(401);
      const junk = await app.request(path, {
        headers: { cookie: `${sessionCookieName(auth)}=junk` },
      });
      expect(junk.status).toBe(401);
      expect(await junk.text()).not.toContain("<script");
    },
  );

  it.each(SCREENS)(
    "sends %s the app to a signed-in person, under the strict policy",
    async (path) => {
      const response = await signedIn(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      const policy = response.headers.get("content-security-policy") ?? "";
      expect(policy.split("; ")).toEqual(
        expect.arrayContaining(["script-src 'self'", "frame-ancestors 'none'"]),
      );
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(await response.text()).toBe(INDEX);
    },
  );

  it("serves each built asset with its own type, to a signed-in person only", async () => {
    const script = await signedIn("/assets/index-a1b2c3d4.js");
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(script.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(await script.text()).toBe(SCRIPT);
    expect(
      (await signedIn("/assets/inter-c3d4e5f6.woff2")).headers.get(
        "content-type",
      ),
    ).toBe("font/woff2");
    expect((await app.request("/assets/index-a1b2c3d4.js")).status).toBe(401);
  });

  it("sends the build's compressed copy the browser accepts, to a signed-in person only", async () => {
    const asset = (
      encoding: string,
      headers: Record<string, string> = { cookie },
    ) =>
      app.request("/assets/index-a1b2c3d4.js", {
        headers: { ...headers, "accept-encoding": encoding },
      });
    const br = await asset("gzip, deflate, br, zstd");
    expect(br.headers.get("content-encoding")).toBe("br");
    expect(br.headers.get("vary")).toBe("Accept-Encoding");
    expect(br.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(br.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(
      brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString(),
    ).toBe(SCRIPT);
    const gz = await asset("br;q=0, gzip");
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString()).toBe(
      SCRIPT,
    );
    const plain = await asset("identity");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toBe("Accept-Encoding");
    expect(await plain.text()).toBe(SCRIPT);
    // A file the build left uncompressed is sent as built.
    const font = await app.request("/assets/inter-c3d4e5f6.woff2", {
      headers: { cookie, "accept-encoding": "br, gzip" },
    });
    expect(font.headers.get("content-encoding")).toBeNull();
    expect(await font.text()).toBe("wOF2");
    const signedOut = await asset("br, gzip", {});
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get("content-encoding")).toBeNull();
    // HEAD answers as GET does, behind the same check.
    const head = await app.request("/assets/index-a1b2c3d4.js", {
      method: "HEAD",
      headers: { cookie, "accept-encoding": "br" },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-encoding")).toBe("br");
    const headSignedOut = await app.request("/assets/index-a1b2c3d4.js", {
      method: "HEAD",
      headers: { "accept-encoding": "br" },
    });
    expect(headSignedOut.status).toBe(401);
    expect(headSignedOut.headers.get("content-encoding")).toBeNull();
    // A compressed SVG keeps the policy that stops its script.
    const svg = await app.request("/assets/logo-d4e5_f6-7.svg", {
      headers: { cookie, "accept-encoding": "br" },
    });
    expect(svg.headers.get("content-encoding")).toBe("br");
    expect(svg.headers.get("content-security-policy")?.split(", ").at(-1)).toBe(
      "default-src 'none'; sandbox",
    );
    // The copies are never their own addresses.
    for (const path of [
      "/assets/index-a1b2c3d4.js.br",
      "/assets/index-a1b2c3d4.js.gz",
    ])
      expect((await signedIn(path)).status, path).toBe(404);
  });

  it("serves no file the build did not write, however the name is spelt", async () => {
    for (const path of [
      "/assets/missing.js",
      "/assets/..%2Findex.html",
      "/assets/%2e%2e%2f..%2fpackage.json",
      "/index.html",
    ])
      expect((await signedIn(path)).status, path).toBe(404);
  });

  it("leaves a path outside its screens to the api, so /api never answers with the app", async () => {
    for (const path of [
      "/api/v1/no-such-route",
      "/administration",
      "/catalogue",
      "/searching",
    ]) {
      const response = await signedIn(path);
      expect(response.status, path).toBe(404);
      expect(response.headers.get("content-type"), path).not.toContain(
        "text/html",
      );
      expect(await response.text(), path).not.toBe(INDEX);
    }
  });

  it("answers 404 to a signed-in person while no build is loaded", async () => {
    const bare = createApp(deps);
    const response = await bare.request("/catalog", { headers: { cookie } });
    expect(response.status).toBe(404);
  });
});

const BROWSER = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

it.each([
  [
    "/admin/people?view=automatic&q=reader%40example.test",
    "/admin/access?tab=rules",
  ],
  ["/admin/people?view=no-access&q=reader", "/admin/access?show=no-access"],
  [
    "/admin/access/?tab=rules&show=invited&q=reader%40example.test&other=reader",
    "/admin/access?tab=rules&show=invited",
  ],
  ["/admin/access?tab=invalid&show=invalid&q=", "/admin/access"],
  [
    "/admin/access?tab=actions&q=reader%40example.test",
    "/admin/access?tab=actions",
  ],
  // Every `q` goes, however often it is written or its name is encoded.
  [
    "/admin/access?q=reader%40example.test&tab=rules&q=other%40example.test",
    "/admin/access?tab=rules",
  ],
  ["/admin/people?%71=reader%40example.test", "/admin/access"],
  // An encoded letter is the same page.
  ["/admin/%70eople?q=reader%40example.test", "/admin/access"],
  ["/%61dmin/%41ccess?q=reader%40example.test", "/admin/access"],
])(
  "removes a saved Access search before sending HTML or a sign-in return for %s",
  async (path, clean) => {
    for (const method of ["GET", "HEAD"]) {
      for (const [headers, location] of [
        [{ ...BROWSER, cookie }, clean],
        [BROWSER, `/sign-in?return=${encodeURIComponent(clean)}`],
      ] as const) {
        const response = await app.request(path, { method, headers });
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(location);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
        expect(await response.text()).toBe("");
      }
    }
    expect((await signedIn(clean)).status).toBe(200);
  },
);

describe("a browser without a session", () => {
  it.each(SCREENS)(
    "is sent from %s to sign-in, carrying the path and query back",
    async (path) => {
      for (const method of ["GET", "HEAD"]) {
        const response = await app.request(path, { method, headers: BROWSER });
        expect(response.status, method).toBe(302);
        expect(response.headers.get("location"), method).toBe(
          `/sign-in?return=${encodeURIComponent(path)}`,
        );
        expect(await response.text(), method).not.toContain("<script");
      }
    },
  );

  it("gets 401 JSON for an asset, an api path, a form post and a request that is no page", async () => {
    const requests: [string, string, string][] = [
      ["/assets/index-a1b2c3d4.js", "GET", BROWSER.accept],
      ["/api/v1/metrics", "GET", BROWSER.accept],
      ["/catalog", "POST", BROWSER.accept],
      ["/catalog", "GET", "application/json"],
      ["/admin/access?q=reader", "GET", "application/json"],
      ["/api/v1/admin/people?q=reader", "GET", BROWSER.accept],
      ["/catalog", "GET", "*/*"],
    ];
    for (const [path, method, accept] of requests) {
      const response = await app.request(path, {
        method,
        headers: { accept },
      });
      expect(response.status, [method, path, accept].join(" ")).toBe(401);
      expect(response.headers.get("location")).toBeNull();
    }
  });
});

describe("a credential that is not a live session", () => {
  const STALE_PATHS = [
    "/catalog",
    "/pages/overview",
    "/assets/index-a1b2c3d4.js",
  ];

  it("goes to sign-in from a screen, and is refused an asset, once its session is signed out", async () => {
    const old = await signInAs(EMAIL);
    expect(
      (await app.request("/catalog", { headers: { cookie: old } })).status,
    ).toBe(200);
    const out = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: {
        cookie: old,
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(out.status).toBe(200);
    const headers = { ...BROWSER, cookie: old };
    const screen = await app.request("/catalog", { headers });
    expect(screen.status).toBe(302);
    expect(screen.headers.get("location")).toBe("/sign-in?return=%2Fcatalog");
    expect(screen.headers.get("content-type")).toBeNull();
    expect(await screen.text()).not.toContain("<script");
    const asset = await app.request("/assets/index-a1b2c3d4.js", { headers });
    expect(asset.status).toBe(401);
    expect(await asset.text()).not.toContain("<script");
  });

  const DEAD = `${sessionCookieName(auth)}=junk`;
  const origin = "http://localhost:3000";

  it("goes to sign-in on our own origin, by HEAD as by GET", async () => {
    for (const method of ["GET", "HEAD"]) {
      const response = await app.request("http://evil.example/catalog?q=net", {
        method,
        headers: { ...BROWSER, cookie: DEAD },
      });
      expect(response.status, method).toBe(302);
      const target = new URL(response.headers.get("location") ?? "", origin);
      expect(target.origin, method).toBe(origin);
      expect(target.pathname, method).toBe("/sign-in");
      expect(target.searchParams.get("return"), method).toBe("/catalog?q=net");
    }
  });

  it("gets no redirect unless it is a browser asking for a screen", async () => {
    const requests: [string, string, Record<string, string>, number][] = [
      ["/catalog", "GET", { accept: "application/json" }, 401],
      ["/catalog", "GET", { ...BROWSER, authorization: "Bearer junk" }, 401],
      // No route takes a POST here, so with a cookie it never reaches a screen.
      ["/catalog", "POST", { ...BROWSER, origin }, 404],
    ];
    for (const [path, method, headers, status] of requests) {
      const response = await app.request(path, {
        method,
        headers: { ...headers, cookie: DEAD },
      });
      expect(response.status, JSON.stringify(headers)).toBe(status);
    }
  });

  // Without a cookie the gate answers, with a dead one the screen: one decision.
  describe.each([
    ["no cookie", {}],
    ["a dead cookie", { cookie: DEAD }],
  ])("with %s", (_name, cookie) => {
    it.each([
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
      "TEXT/HTML",
      "application/json , text/html;q=0.1",
      "text/html;charset=utf-8",
    ])("goes to sign-in, with no body type, on Accept: %s", async (accept) => {
      for (const method of ["GET", "HEAD"]) {
        const response = await app.request("/catalog", {
          method,
          headers: { accept, ...cookie },
        });
        expect(response.status, method).toBe(302);
        expect(response.headers.get("location"), method).toBe(
          "/sign-in?return=%2Fcatalog",
        );
        expect(response.headers.get("content-type"), method).toBeNull();
      }
    });

    it.each([
      "text/htmlx",
      "xtext/html",
      "text/html-foo",
      "text/html;q=0",
      "text/html; Q=0.000",
      "*/*",
      "text/*",
    ])("gets 401 on Accept: %s", async (accept) => {
      for (const method of ["GET", "HEAD"]) {
        const response = await app.request("/catalog", {
          method,
          headers: { accept, ...cookie },
        });
        expect(response.status, method).toBe(401);
        expect(response.headers.get("location"), method).toBeNull();
      }
    });
  });

  it("never reaches a screen by a method no screen takes", async () => {
    const send = (method: string, origin?: string) =>
      app.request("/catalog", {
        method,
        headers: { ...BROWSER, cookie: DEAD, ...(origin && { origin }) },
      });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect((await send(method, origin)).status, method).toBe(404);
      expect((await send(method)).status, method).toBe(403);
      expect((await send(method, "https://evil.example")).status, method).toBe(
        403,
      );
    }
    expect((await send("OPTIONS", origin)).status).toBe(404);
    expect((await send("OPTIONS")).status).toBe(404);
  });

  it("is refused as a bearer token or an API key with no cookie", async () => {
    for (const authorization of [
      "Bearer junk",
      `Bearer mb_sk_${randomUUID().replaceAll("-", "")}`,
    ])
      for (const path of STALE_PATHS)
        for (const method of ["GET", "HEAD"]) {
          const response = await app.request(path, {
            method,
            headers: { ...BROWSER, authorization },
          });
          expect(response.status, `${method} ${path}`).toBe(401);
        }
  });

  it("is refused with 403 once access/assignments.yml no longer names its person", async () => {
    const rule = {
      email: `gone-${randomUUID()}@spa.example.com`,
      roles: ["viewer"],
    };
    assignments.push(rule);
    await grantAccess(assignments);
    const gone = await signInAs(rule.email);
    expect(
      (await app.request("/catalog", { headers: { cookie: gone } })).status,
    ).toBe(200);
    assignments.splice(assignments.indexOf(rule), 1);
    await grantAccess(assignments);
    for (const path of STALE_PATHS)
      for (const method of ["GET", "HEAD"]) {
        const response = await app.request(path, {
          method,
          headers: { ...BROWSER, cookie: gone },
        });
        expect(response.status, `${method} ${path}`).toBe(403);
        expect(await response.text()).not.toContain("<script");
      }
  });
});

describe("a signed-in person", () => {
  it("gets HEAD of a screen with the GET's headers", async () => {
    const response = await app.request("/catalog/terms", {
      method: "HEAD",
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("gets an SVG asset under the sandbox brand SVGs have", async () => {
    const response = await signedIn("/assets/logo-d4e5_f6-7.svg");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(
      response.headers.get("content-security-policy")?.split(", ").at(-1),
    ).toBe("default-src 'none'; sandbox");
  });
});

describe("isScreenPath", () => {
  it("names exactly the paths the SPA's routes answer", async () => {
    const others = [
      "/api/v1/metrics",
      "/administration",
      "/catalogue",
      "/searching",
      "/search/more",
      "/sign-in",
      "/assets/index-a1b2c3d4.js",
      "/brand/logo.svg",
    ];
    for (const path of [...SCREENS, ...others]) {
      const { pathname } = new URL(path, "http://localhost:3000");
      const served = (await (await signedIn(path)).text()) === INDEX;
      expect(isScreenPath(pathname, DEFAULT_UI), path).toBe(served);
    }
  });
});

describe("loadSpa", () => {
  it("refuses a build holding a file type it would have to guess", () => {
    expect(() => loadSpa(built({ "assets/notes.txt": "?" }))).toThrow(
      "assets/notes.txt",
    );
  });

  it("refuses a link in place of a file", () => {
    const folder = built();
    symlinkSync("/etc/hosts", join(folder, "assets/hosts.js"));
    expect(() => loadSpa(folder)).toThrow("assets/hosts.js");
  });

  it("refuses a compressed copy of no file it serves, or a link in its place", () => {
    for (const name of ["gone-a1b2c3d4.js.br", "notes.txt.gz", "app.js.br"])
      expect(() => loadSpa(built({ [`assets/${name}`]: "?" })), name).toThrow(
        `assets/${name}`,
      );
    const folder = built();
    symlinkSync("/etc/hosts", join(folder, "assets/index-b2c3d4e5.css.br"));
    expect(() => loadSpa(folder)).toThrow("assets/index-b2c3d4e5.css.br");
  });

  it("refuses a compressed copy that does not decode to its file", () => {
    const folder = built();
    writeFileSync(
      join(folder, "assets/index-b2c3d4e5.css.br"),
      brotliCompressSync("body { display: none; }"),
    );
    expect(() => loadSpa(folder)).toThrow("assets/index-b2c3d4e5.css.br");
    const gz = built();
    writeFileSync(join(gz, "assets/index-b2c3d4e5.css.gz"), "not gzip");
    expect(() => loadSpa(gz)).toThrow("assets/index-b2c3d4e5.css.gz");
  });

  it("refuses an asset name without vite's content hash", () => {
    for (const name of ["app.js", "app-1234567.js", "index-a1b2c3d4.min.js"])
      expect(() => loadSpa(built({ [`assets/${name}`]: "?" })), name).toThrow(
        `assets/${name}`,
      );
  });

  it("refuses a link in place of the build folder or its assets folder", () => {
    const target = built();
    const linked = join(mkdtempSync(join(tmpdir(), "mb-spa-")), "dist");
    symlinkSync(target, linked);
    expect(() => loadSpa(linked)).toThrow(linked);
    const folder = built();
    renameSync(join(folder, "assets"), join(folder, "real-assets"));
    symlinkSync(join(folder, "real-assets"), join(folder, "assets"));
    expect(() => loadSpa(folder)).toThrow(join(folder, "assets"));
  });

  it("refuses a folder without index.html, naming the build to run", () => {
    expect(() => loadSpa(mkdtempSync(join(tmpdir(), "mb-spa-")))).toThrow(
      "pnpm --filter @metrics-book/web build",
    );
  });
});

/** A sample address under each section's paths. */
const SECTION_SAMPLE: Record<Section, string> = {
  home: "/",
  catalog: "/catalog/terms",
  search: "/search?q=net",
  inbox: "/inbox",
  goals: "/goals",
  saved: "/saved",
  questions: "/questions",
  reports: "/reports/executive/flash",
  pages: "/pages/executive/flash",
  apps: "/apps/purchasing/orders",
  book: "/book/areas/sales",
  settings: "/settings/connections",
  admin: "/admin/people",
};

const off = (...sections: Section[]): Ui => ({
  ...DEFAULT_UI,
  sections: { off: sections },
});

/** An app whose project serves what `ui` says. Only the shell's ui block is read. */
const appWith = (ui: Ui) =>
  createApp({
    ...deps,
    spa: loadSpa(built()),
    pages: { shell: { ui } } as unknown as PageCatalog,
  });

describe("the section of each screen path", () => {
  it("gives every SPA_PATHS entry exactly one section, and names no other path", () => {
    expect(Object.keys(SPA_SECTION_OF).sort()).toEqual([...SPA_PATHS].sort());
    for (const path of SPA_PATHS)
      expect(SECTIONS, path).toContain(SPA_SECTION_OF[path]);
  });

  it("gives every section at least one path", () => {
    for (const section of SECTIONS)
      expect(
        SPA_PATHS.filter((path) => SPA_SECTION_OF[path] === section),
        section,
      ).not.toEqual([]);
  });

  it("serves everything by default and drops the paths of an off section only", () => {
    expect(servedPaths(DEFAULT_UI)).toEqual(SPA_PATHS);
    expect(servedPaths(off("catalog", "admin"))).toHaveLength(
      SPA_PATHS.length - 2,
    );
    expect(isScreenPath("/catalog", off("catalog"))).toBe(false);
    expect(isScreenPath("/catalog/terms", off("catalog"))).toBe(false);
    expect(isScreenPath("/search", off("catalog"))).toBe(true);
    expect(isScreenPath("/apps/purchasing", off("apps"))).toBe(false);
    expect(isScreenPath("/pages/sales", off("apps"))).toBe(true);
    expect(isScreenPath("/apps/purchasing", off("pages"))).toBe(true);
    expect(isScreenPath("/pages/sales", off("pages"))).toBe(false);
  });
});

describe("a section that is off", () => {
  it.each(SECTIONS)(
    "answers %s as an unknown path does, and the others as the app",
    async (section) => {
      const gated = appWith(off(section));
      const unknown = await gated.request("/no-such-screen", {
        headers: { cookie },
      });
      for (const each of SECTIONS) {
        const response = await gated.request(SECTION_SAMPLE[each], {
          headers: { cookie },
        });
        if (each === section) {
          expect(response.status, each).toBe(unknown.status);
          expect(await response.text(), each).toBe(
            await unknown.clone().text(),
          );
        } else {
          expect(response.status, each).toBe(200);
          expect(await response.text(), each).toBe(INDEX);
        }
      }
    },
  );

  it("sends a signed-out browser to a served section's sign-in only, and an off one answers 401", async () => {
    const gated = appWith(off("catalog"));
    const served = await gated.request("/goals", { headers: BROWSER });
    expect(served.status).toBe(302);
    const hidden = await gated.request("/catalog", { headers: BROWSER });
    expect(hidden.status).toBe(401);
    expect(hidden.headers.get("location")).toBeNull();
  });
});

describe("a project that serves no screens", () => {
  const none = { ...DEFAULT_UI, enabled: false };
  const quiet = appWith(none);

  it("answers every screen path as an unknown path", async () => {
    const unknown = await quiet.request("/no-such-screen", {
      headers: { cookie },
    });
    for (const section of SECTIONS) {
      const response = await quiet.request(SECTION_SAMPLE[section], {
        headers: { cookie },
      });
      expect(response.status, section).toBe(unknown.status);
      expect(await response.text(), section).not.toContain("<script");
    }
    expect(unknown.status).toBe(404);
  });

  it("still answers sign-in, consent, device, brand, docs, assets and the api", async () => {
    const answered = async (path: string, headers: Record<string, string>) =>
      (await quiet.request(path, { headers })).status;
    expect(await answered("/sign-in", {})).toBe(200);
    expect(await answered("/device", { cookie })).toBe(200);
    expect(await answered("/assets/index-a1b2c3d4.js", { cookie })).toBe(200);
    expect(await answered("/api/v1/no-such-route", { cookie })).toBe(404);
    // Public paths: a path the gate does not judge is not a 401, whatever the project baked.
    expect(await answered("/brand/brand.json", {})).not.toBe(401);
    expect(await answered("/api/v1/me", {})).toBe(401);
    expect(await answered("/docs", {})).not.toBe(401);
    expect(await answered("/consent", { cookie })).not.toBe(401);
  });

  it("ends a sign-in on a page that says no screens are served, to a signed-in person only", async () => {
    expect((await quiet.request("/signed-in")).status).toBe(401);
    const response = await quiet.request("/signed-in", { headers: { cookie } });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("You are signed in");
    expect(body).toContain("serves no screens");
    expect(body).not.toContain("<script");
  });

  it("refuses the signed-in page with 403 to a person no longer admitted", async () => {
    const rule = {
      email: `gone-${randomUUID()}@spa.example.com`,
      roles: ["viewer"],
    };
    assignments.push(rule);
    await grantAccess(assignments);
    const gone = await signInAs(rule.email);
    const page = () =>
      quiet.request("/signed-in", { headers: { cookie: gone } });
    expect((await page()).status).toBe(200);
    assignments.splice(assignments.indexOf(rule), 1);
    await grantAccess(assignments);
    const refused = await page();
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain(rule.email);
  });

  it("serves no report frame with reports and pages off, or nothing served", async () => {
    const unknown = await quiet.request("/no-such-screen", {
      headers: { cookie },
    });
    for (const gated of [quiet, appWith(off("reports", "pages"))]) {
      const frame = await gated.request("/report-frame", {
        headers: { cookie },
      });
      expect(frame.status).toBe(unknown.status);
      expect(await frame.text()).toBe(await unknown.clone().text());
    }
    for (const ui of [off("catalog"), off("reports"), off("pages")]) {
      const served = await appWith(ui).request("/report-frame", {
        headers: { cookie },
      });
      expect(served.status).toBe(200);
    }
  });
});

describe("where a sign-in lands", () => {
  it("keeps a return path into a served section, else / while home is served", () => {
    expect(signInLanding("/reports/a/b", off("catalog"))).toBe("/reports/a/b");
    expect(signInLanding(undefined, DEFAULT_UI)).toBe("/");
  });

  it("goes to the first served section in SECTIONS order when home is off", () => {
    expect(landingPath(off("home"))).toBe("/catalog");
    expect(landingPath(off("home", "catalog", "search"))).toBe("/inbox");
  });

  it("ends on the signed-in page when nothing is served, return path or not", () => {
    const none = { ...DEFAULT_UI, enabled: false };
    expect(landingPath(none)).toBeNull();
    expect(signInLanding("/catalog", none)).toBe("/signed-in");
  });

  it("treats a return path into an off section as none", () => {
    const ui = off("home", "catalog");
    expect(authorizeReturn("/catalog/terms", ui)).toBe("");
    expect(signInLanding("/catalog/terms", ui)).toBe("/search");
    expect(signInLanding("/goals", ui)).toBe("/goals");
  });

  it("lands the sign-in form as the project serves", async () => {
    const land = async (ui: Ui, returnTo: string) => {
      await grantAccess(assignments);
      const response = await appWith(ui).request("/sign-in", {
        method: "POST",
        headers: {
          origin: "http://localhost:3000",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          dev_email: EMAIL,
          return_to: returnTo,
        }).toString(),
      });
      expect(response.status).toBe(303);
      return response.headers.get("location");
    };
    expect(await land(DEFAULT_UI, "/goals")).toBe("/goals");
    expect(await land(DEFAULT_UI, "")).toBe("/");
    expect(await land(off("home"), "")).toBe("/catalog");
    expect(await land(off("catalog"), "/catalog/terms")).toBe("/");
    expect(await land({ ...DEFAULT_UI, enabled: false }, "/goals")).toBe(
      "/signed-in",
    );
  });
});
