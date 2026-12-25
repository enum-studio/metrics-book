import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { accessWith } from "../../test/access.js";
import { bakedProject, brandJson, PNG, SVG } from "../../test/brand.js";
import { roleUrl } from "../../test/database.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { logger } from "../../test/log-sink.js";
import { loadBrand } from "./load.js";
import { BRAND_FILE_TYPES, BRAND_PATHS, ROOT_ICONS } from "./paths.js";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => pool.end());
const authFor = (access: ReturnType<typeof accessWith>) =>
  createAuth({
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
const auth = authFor(accessWith());
const PLANTED = "<script>alert('planted')</script>";
const root = bakedProject({
  "evil.html": PLANTED,
  "index.html": PLANTED,
  "brand.json.bak": PLANTED,
  "favicon.svgz": PLANTED,
  "logo.svg.map": PLANTED,
});
// What the fixture bakes under a name the api serves: each must answer 200,
// and every other name in the map 404.
const BAKED = new Set(
  readdirSync(join(root, "brand")).filter((name) => name in BRAND_FILE_TYPES),
);
const app = createApp({
  pool,
  gitSha: "3b5aa24",
  logger,
  auth,
  brand: loadBrand(root),
});
const get = (path: string) => app.request(path);

describe("the brand files the api serves", () => {
  it.each(Object.entries(BRAND_FILE_TYPES))(
    "serves %s as %s and nothing else",
    async (name, type) => {
      const response = await get(`/brand/${name}`);
      if (!BAKED.has(name)) {
        expect(response.status).toBe(404);
        return;
      }
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
    },
  );

  it("sends an SVG with its own policy, nosniff and the exact type, after the api's own policy", async () => {
    const response = await get("/brand/mark.svg");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe(
      `${CONTENT_SECURITY_POLICY}, default-src 'none'; sandbox`,
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).toBe(SVG);
  });

  it("gives every file the same three headers, whatever the file", async () => {
    expect(BAKED.size).toBeGreaterThanOrEqual(9);
    for (const path of BRAND_PATHS.filter((p) =>
      BAKED.has(p.slice("/brand/".length)),
    )) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("x-content-type-options"), path).toBe(
        "nosniff",
      );
      expect(response.headers.get("content-security-policy"), path).toContain(
        "default-src 'none'; sandbox",
      );
      expect(response.headers.get("content-type"), path).toBe(
        BRAND_FILE_TYPES[path.slice("/brand/".length)],
      );
    }
  });

  it("sends a file by the type the map names, not by what it holds", async () => {
    const response = await get("/brand/favicon.ico");
    expect(response.headers.get("content-type")).toBe(
      "image/vnd.microsoft.icon",
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
  });

  it("answers 404 for a name in the list whose file the project does not have", async () => {
    const response = await get("/brand/logo.png");
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toBe("image/png");
  });

  it("serves a file planted next to the real ones to nobody", async () => {
    for (const name of [
      "evil.html",
      "index.html",
      "brand.json.bak",
      "favicon.svgz",
      "logo.svg.map",
      "",
    ]) {
      const response = await get(`/brand/${name}`);
      expect(response.status, name).toBeGreaterThanOrEqual(401);
      expect(await response.text(), name).not.toContain("planted");
    }
  });

  it("serves no path trick as a file", async () => {
    for (const path of [
      "/brand/%2e%2e%2fbrand/mark.svg",
      "/brand/..%5cmark.svg",
      "/brand/..%2fbrand/mark.svg",
      "/brand%2Fmark.svg",
      "/brand/mark.svg/",
      "/brand/mark.svg%00",
      "/brand/mark.svg%00.png",
      "/brand/mark.svg%5c",
      "/brand/%5cmark.svg",
      "/Brand/mark.svg",
      "/brand/Mark.svg",
      "/brand/MARK.SVG",
      "/brand/mark.svg.",
      "/brand/mark.svg%20",
      "/brand//mark.svg",
      // The double slash as the first thing in the path: a bare "//brand/..."
      // would be read as the host "brand".
      "http://localhost//brand/mark.svg",
    ]) {
      expect((await get(path)).status, path).not.toBe(200);
    }
  });

  it("lets a raw backslash reach no file but the one it spells", async () => {
    // The URL parser reads \ as /, so this is the request /brand/evil.html.
    for (const path of ["/brand\\evil.html", "/brand\\..\\brand\\evil.html"]) {
      const response = await get(path);
      expect(response.status, path).toBeGreaterThanOrEqual(401);
      expect(await response.text(), path).not.toContain("planted");
    }
  });

  it("answers only GET and HEAD", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await app.request("/brand/mark.svg", { method });
      expect(response.status, method).not.toBe(200);
    }
    const head = await app.request("/brand/mark.svg", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it.each(ROOT_ICONS)(
    "serves %s at the root as well, the same answer as under /brand/, with no credential",
    async (name) => {
      const [root, branded] = await Promise.all([
        get(`/${name}`),
        get(`/brand/${name}`),
      ]);
      expect(root.status).toBe(branded.status);
      if (!BAKED.has(name)) {
        expect(root.status).toBe(404);
        return;
      }
      expect(root.status).toBe(200);
      for (const header of [
        "content-type",
        "content-security-policy",
        "x-content-type-options",
        "cache-control",
        "etag",
      ])
        expect(root.headers.get(header), header).toBe(
          branded.headers.get(header),
        );
      expect(Buffer.from(await root.arrayBuffer())).toEqual(
        Buffer.from(await branded.arrayBuffer()),
      );
    },
  );

  it("serves no other brand file at the root", async () => {
    for (const name of Object.keys(BRAND_FILE_TYPES).filter(
      (each) => !ROOT_ICONS.includes(each),
    ))
      expect((await get(`/${name}`)).status, name).toBe(401);
  });

  it("needs no credential, and takes none to serve a different answer", async () => {
    const response = await app.request("/brand/mark.svg", {
      headers: { authorization: "Bearer junk", cookie: "a=b" },
    });
    expect(response.status).toBe(200);
  });
});

describe("loading the brand at start", () => {
  it("reads brand.json and only the files the map names", () => {
    const brand = loadBrand(root);
    expect(brand.name).toBe("Acme Metrics");
    expect([...brand.files.keys()].sort()).toEqual(
      [
        "brand.json",
        "favicon.ico",
        "favicon.svg",
        "icon-192.png",
        "icon-512.png",
        "mark-dark.svg",
        "mark.svg",
        "palette.css",
        "social.png",
      ].sort(),
    );
  });

  it("refuses a folder with no brand.json", () => {
    const empty = bakedProject();
    writeFileSync(join(empty, "brand", "brand.json"), "not json");
    expect(() => loadBrand(empty)).toThrow(/brand\.json/);
    expect(() => loadBrand(join(empty, "nothing"))).toThrow(/mb build/);
  });

  it("refuses a link in the folder, which would serve whatever it names", () => {
    const linked = bakedProject();
    symlinkSync("/etc/hosts", join(linked, "brand", "social.png.x"));
    expect(() => loadBrand(linked)).not.toThrow();
    const folder = join(linked, "brand");
    writeFileSync(join(linked, "secret"), "x");
    symlinkSync(join(linked, "secret"), join(folder, "logo.png"));
    expect(() => loadBrand(linked)).toThrow(/logo\.png.*plain file/);
  });

  it("refuses a file over 1 MiB, and a folder where a file belongs", () => {
    const big = bakedProject({ "social.png": Buffer.alloc(1024 * 1024 + 1) });
    expect(() => loadBrand(big)).toThrow(/social\.png.*1048576/);
    const folderInstead = bakedProject();
    mkdirSync(join(folderInstead, "brand", "logo.svg"));
    expect(() => loadBrand(folderInstead)).toThrow(/logo\.svg.*plain file/);
  });

  it.each([
    ["javascript:alert(1)"],
    ["http://intranet.acme.example/help"],
    ["data:text/html,<script>1</script>"],
    ["//evil.example/help"],
    // A mail header, and a host the reader does not see.
    ["mailto:help@acme.example?bcc=spy%40evil.example"],
    ["mailto:help@acme.example#x"],
    ["mailto:a%0D%0ABcc%3Ax@evil.example"],
    ["https://good\\evil.example/"],
    ["https://good.example/a\\b"],
    ["https://metrics.acme.example@evil.example/help"],
    ["https://@evil.example/help"],
    ["https:///help"],
    ["https:"],
  ])("refuses a support contact of %s, naming the field", (support) => {
    const bad = bakedProject({}, brandJson({ support }));
    expect(() => loadBrand(bad)).toThrow(/support/);
  });

  it("refuses a path in brand.json that no served file backs", () => {
    const bad = bakedProject(
      {},
      brandJson({ paths: { mark: "/brand/gone.svg" } }),
    );
    expect(() => loadBrand(bad)).toThrow(/paths\.mark/);
    const outside = bakedProject(
      {},
      brandJson({ paths: { mark: "https://evil.example/x.svg" } }),
    );
    expect(() => loadBrand(outside)).toThrow(/paths\.mark/);
  });
});

describe("the project's stylesheet", () => {
  const CSS =
    "@layer project { @scope ([data-mb-page]) to ([data-mb-sealed]) {} }\n";
  const digest = createHash("sha256").update(CSS).digest("hex");
  const styles = {
    url: `/brand/project.css?v=${digest.slice(0, 16)}`,
    digest,
  };

  it("is served as the build wrote it, and named by the shell's answer", async () => {
    const brand = loadBrand(
      bakedProject({ "project.css": CSS }, brandJson({ styles })),
    );
    expect(brand.styles).toEqual(styles);
    const branded = createApp({ pool, gitSha: "styles", logger, auth, brand });
    const response = await branded.request(styles.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CSS);
    expect(response.headers.get("content-type")).toBe(
      "text/css; charset=utf-8",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("etag")).toBe(`"${digest}"`);
    // The file as it was written is no path of the api, and as for any other the
    // answer does not say so.
    expect((await branded.request("/brand/styles.css")).status).toBe(401);
  });

  it("stops the start when it is not the copy the build checked", () => {
    for (const [files, given] of [
      [{ "project.css": `${CSS} body { display: none }` }, { styles }],
      [{ "project.css": CSS }, {}],
      [{}, { styles }],
      [{ "project.css": CSS }, { styles: { ...styles, digest: "0" } }],
      [
        { "project.css": CSS },
        { styles: { ...styles, url: "https://outside.example/x.css" } },
      ],
    ] as const)
      expect(() => loadBrand(bakedProject(files, brandJson(given)))).toThrow(
        "styles",
      );
  });

  it("is absent when the project has none", () => {
    const brand = loadBrand(bakedProject({}, brandJson({})));
    expect(brand.styles).toBeNull();
    expect(brand.files.has("project.css")).toBe(false);
  });
});

it("serves only configured fonts and look.css with fixed types, ETags and brand headers", async () => {
  const types = {
    woff2: "font/woff2",
    woff: "font/woff",
    ttf: "font/ttf",
    otf: "font/otf",
  };
  const names = Object.keys(types).map((ext) => `acme-400.${ext}`);
  const root = bakedProject(
    { "look.css": ":root { --radius-card: 8px; }" },
    brandJson({ font_files: names }),
  );
  mkdirSync(join(root, "brand/fonts"));
  for (const name of [...names, "unlisted-400.woff2"])
    writeFileSync(join(root, "brand/fonts", name), "font bytes");
  const branded = createApp({
    pool,
    gitSha: "fonts",
    logger,
    auth,
    brand: loadBrand(root),
  });
  for (const [ext, type] of Object.entries(types)) {
    const path = `/brand/fonts/acme-400.${ext}`;
    const response = await branded.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(type);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'; sandbox",
    );
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(response.headers.get("access-control-allow-origin")).toBe("null");
    const etag = response.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect(
      (
        await branded.request(path, {
          headers: { "if-none-match": etag ?? "" },
        })
      ).status,
    ).toBe(304);
  }
  const css = await branded.request("/brand/look.css");
  expect(css.status).toBe(200);
  expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(css.headers.get("content-security-policy")).toContain(
    "default-src 'none'; sandbox",
  );
  expect(css.headers.get("x-content-type-options")).toBe("nosniff");
  for (const path of [
    "/brand/fonts/unlisted-400.woff2",
    "/brand/fonts/acme-400.woff2/",
    "/brand/fonts/acme-400.woff2%00",
    "/brand/fonts/..%2facme-400.woff2",
  ]) {
    const unknown = await branded.request("/unknown");
    const response = await branded.request(path);
    expect(response.status).toBe(unknown.status);
    expect(await response.text()).toBe(await unknown.text());
  }
});

it("lets the pages of declared apps and frontends read the fonts, by exact origin, and no other site", async () => {
  const font = "acme-400.woff2";
  const root = bakedProject({}, brandJson({ font_files: [font] }));
  mkdirSync(join(root, "brand/fonts"));
  writeFileSync(join(root, "brand/fonts", font), "font bytes");
  const declared = "https://purchasing.example.com";
  const frontend = "https://portal.example.com";
  const branded = createApp({
    pool,
    gitSha: "app-fonts",
    logger,
    auth: authFor({
      ...accessWith(),
      apps: new Map([
        [
          "portal",
          {
            name: "portal",
            redirect_uris: ["https://signin.example.com/callback"],
            origins: [frontend],
            scopes: ["metrics:read"],
          },
        ],
      ]),
    }),
    brand: loadBrand(root),
    apps: {
      origins: [declared],
      frameOrigins: () => Promise.resolve([]),
      token: () => Promise.reject(new Error("not asked here")),
    },
  });
  const ask = (path: string, headers: Record<string, string>) =>
    branded.request(path, { headers });
  const path = `/brand/fonts/${font}`;

  const answer = await ask(path, { origin: declared });
  expect(answer.status).toBe(200);
  expect(answer.headers.get("access-control-allow-origin")).toBe(declared);
  expect(answer.headers.get("access-control-allow-credentials")).toBeNull();
  expect(answer.headers.get("vary")).toBe("Origin");
  const unchanged = await ask(path, {
    origin: declared,
    "if-none-match": answer.headers.get("etag") ?? "",
  });
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("access-control-allow-origin")).toBe(declared);

  const own = await ask(path, { origin: frontend });
  expect(own.headers.get("access-control-allow-origin")).toBe(frontend);
  expect(own.headers.get("access-control-allow-credentials")).toBeNull();
  expect(own.headers.get("vary")).toBe("Origin");

  for (const origin of [
    "https://other.example.com",
    // A redirect URI is no origin of the frontend's pages.
    "https://signin.example.com",
    "http://portal.example.com",
    `${frontend}:8443`,
    "http://purchasing.example.com",
    "https://purchasing.example.com:8443",
    "https://purchasing.example.com.example.org",
    "https://PURCHASING.example.com",
    `${declared}/`,
    "null",
    undefined,
  ]) {
    const other = await ask(path, origin === undefined ? {} : { origin });
    // What the report frame is told, as before.
    expect(other.headers.get("access-control-allow-origin")).toBe("null");
    expect(other.headers.get("vary")).toBe("Origin");
  }
  // The fonts alone: a stylesheet needs no CORS, and brand.json gives none.
  for (const file of ["/brand/brand.json", "/brand/palette.css"])
    for (const origin of [declared, frontend])
      expect(
        (await ask(file, { origin })).headers.get(
          "access-control-allow-origin",
        ),
      ).toBeNull();
});
