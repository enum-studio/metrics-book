import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { serve } from "@hono/node-server";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { grantAccess } from "../../test/database-grants.js";
import { accessWith } from "../../test/access.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createApp } from "../app.js";
import { createAuth, cookiePrefixFor } from "../auth/auth.js";
import { loadDocs } from "../spa/docs.js";
import { CONTENT_SECURITY_POLICY } from "./security-headers.js";
import { createAuthorizer } from "../access/authorize.js";
import { createPreferences } from "../services/preferences.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

const SCRIPT = "console.log('docs');";
const HTML = `<h1>Version docs</h1><script>${SCRIPT}</script><script src="/docs/_astro/app.js"></script>`;
const HASH = createHash("sha256").update(SCRIPT).digest("base64");
const POLICY = `default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'sha256-${HASH}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const folder = await mkdtemp(join(tmpdir(), "mb-docs-"));
const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const access = accessWith({
  email: "docs-reader@example.com",
  roles: ["viewer"],
});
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
const deps = { pool, auth, logger, gitSha: "3b5aa24" };
beforeAll(async () => {
  await grantAccess(access);
  await mkdir(join(folder, "_astro"));
  await mkdir(join(folder, "guide"));
  await writeFile(join(folder, "index.html"), HTML);
  await writeFile(join(folder, "guide/index.html"), HTML);
  await writeFile(join(folder, "_astro/app.js"), SCRIPT);
  await writeFile(join(folder, "search.wasm"), "wasm");
});
afterAll(async () => {
  await pool.end();
  await rm(folder, { recursive: true, force: true });
});
const builtApp = async () =>
  createApp({ ...deps, docs: await loadDocs(folder) });

it("serves public docs with the exact CSP, including distinct inline hashes", async () => {
  const app = await builtApp();
  for (const path of ["/docs/", "/docs/guide/", "/docs/index.html"])
    for (const headers of [
      {},
      {
        authorization: "Bearer junk",
        cookie: `${SESSION_COOKIE}=junk`,
      },
    ]) {
      const response = await app.request(path, { headers });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(HTML);
      expect(response.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(response.headers.get("content-security-policy")).toBe(POLICY);
      expect(response.headers.get("cache-control")).toBe("no-cache");
    }
});

it("redirects the bare path, supports HEAD and caches only Astro assets immutably", async () => {
  const app = await builtApp();
  const redirect = await app.request("/docs");
  expect(redirect.status).toBe(308);
  expect(redirect.headers.get("location")).toBe("/docs/");
  const head = await app.request("/docs/", { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(head.headers.get("content-security-policy")).toBe(POLICY);
  const asset = await app.request("/docs/_astro/app.js");
  expect(await asset.text()).toBe(SCRIPT);
  expect(asset.headers.get("cache-control")).toBe(
    "public, max-age=31536000, immutable",
  );
  const wasm = await app.request("/docs/search.wasm");
  expect(wasm.headers.get("content-type")).toBe("application/wasm");
  expect(wasm.headers.get("cache-control")).toBe("no-cache");
});

it("never serves a path outside the startup map or accepts a write method", async () => {
  const app = await builtApp();
  for (const path of [
    "/docs/../package.json",
    "/docs/%2e%2e/package.json",
    "/docs/%2e%2e%2fpackage.json",
    "/docs/missing",
    "/docs/guide",
  ]) {
    // A forged URL tests the map directly. The server adapter normalizes dot segments before routing.
    const request = new Request("http://localhost/docs/");
    Object.defineProperty(request, "url", { value: `http://localhost${path}` });
    const response = await app.fetch(request);
    expect(response.status, path).toBe(404);
    expect(await response.text()).toBe("Not Found");
  }
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const response = await app.request("/docs/", { method });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(HTML);
  }
});

it("answers public 404s with no build, whether unset or absent", async () => {
  for (const absent of [undefined, join(folder, "absent")]) {
    expect(await loadDocs(absent)).toBeNull();
    const app = createApp({ ...deps, docs: await loadDocs(absent) });
    for (const path of [
      "/docs",
      "/docs/",
      "/docs/guide/",
      "/docs/_astro/app.js",
    ])
      expect((await app.request(path)).status, path).toBe(404);
  }
});

it("loads the real docs build and serves its WOFF fonts and Markdown copies", async () => {
  // Built as the Dockerfile's docs stage builds it. Vitest sets BASE_URL=/
  // in its own environment, and in Astro's server code that variable
  // overrides the configured base, so it goes, with the docs' own switches.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !["BASE_URL", "MB_DOCS_BASE", "MB_DOCS_SITE"].includes(name),
    ),
  );
  execFileSync("pnpm", ["--filter", "@metrics-book/docs", "build"], {
    env: { ...env, ASTRO_TELEMETRY_DISABLED: "1" },
  });
  const site = await loadDocs("../docs/dist");
  expect(site).not.toBeNull();
  const font = [...(site?.files ?? [])].find(([path]) =>
    path.endsWith(".woff"),
  );
  expect(font?.[1].type).toBe("font/woff");
  const app = createApp({ ...deps, docs: site });
  const home = await app.request("/docs/");
  expect(home.status).toBe(200);
  // Starlight's own sidebar links keep the base, as a deployment serves them.
  const sidebar =
    (await home.text())
      .split('id="starlight__sidebar"')[1]
      ?.split("</nav>")[0] ?? "";
  expect(sidebar).toContain('href="/docs/quickstart/"');
  expect(sidebar).not.toMatch(/href="\/(?!docs\/)/);
  expect((await app.request(font?.[0] ?? "/missing-font")).status).toBe(200);
  // Each page's Markdown copy and the llms.txt index, for agents.
  const markdown = await app.request("/docs/quickstart.md");
  expect(markdown.status).toBe(200);
  expect(markdown.headers.get("content-type")).toBe(
    "text/markdown; charset=utf-8",
  );
  expect(await markdown.text()).toMatch(/^# Quickstart\n/);
  const index = await app.request("/docs/llms.txt");
  expect(index.status).toBe(200);
  expect(await index.text()).toContain("/docs/quickstart.md");
});

it("keeps data, SPA and missing responses under their own CSP", async () => {
  const app = createApp({
    ...deps,
    docs: await loadDocs(folder),
    spa: { index: new TextEncoder().encode(HTML), assets: new Map() },
    preferences: createPreferences({
      pool,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: signInAudit,
    }),
  });
  const signedIn = await app.request("/api/auth/dev/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "docs-reader@example.com" }),
  });
  expect(signedIn.status).toBe(200);
  const cookie = signedIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  for (const [path, status] of [
    ["/api/v1/me", 200],
    ["/catalog", 200],
    ["/no-such-path", 404],
    ["/docs/missing", 404],
  ] as const) {
    const response = await app.request(path, { headers: { cookie } });
    expect(response.status, path).toBe(status);
    expect(response.headers.get("content-security-policy"), path).toBe(
      CONTENT_SECURITY_POLICY,
    );
  }
});

// The server resolves a plain ".." and the data gate answers. It refuses one
// written as %2e itself, since @hono/node-server 2.1.13.
it("normalizes raw dot segments at the real server and keeps the data gate", async () => {
  const app = await builtApp();
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected TCP address");
    for (const [path, status] of [
      ["/docs/", 200],
      ["/docs/../api/v1/me", 401],
      ["/docs/%2e%2e/api/v1/me", 400],
      ["/docs/../package.json", 401],
      ["/docs/%2e%2e/package.json", 400],
      ["/docs/%2e%2e%2fpackage.json", 404],
    ] as const) {
      const response = await new Promise<{ status?: number; body: string }>(
        (resolve, reject) => {
          const sent = request(
            { host: "127.0.0.1", port: address.port, path },
            (received) => {
              let body = "";
              received.on("data", (chunk: Buffer) => {
                body += chunk.toString();
              });
              received.on("end", () => {
                resolve({ status: received.statusCode, body });
              });
            },
          );
          sent.on("error", reject);
          sent.end();
        },
      );
      expect(response.status, path).toBe(status);
      if (status !== 200) expect(response.body, path).not.toContain(HTML);
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});

it("refuses more than 64 MiB with the measured total", async () => {
  const large = await mkdtemp(join(folder, "large-"));
  try {
    for (const name of ["one.wasm", "two.wasm"]) {
      await writeFile(join(large, name), "");
      await truncate(join(large, name), 32 * 1024 * 1024);
    }
    await writeFile(join(large, "three.txt"), "x");
    const refusal = await loadDocs(large).then(
      () => "accepted",
      (error: unknown) => String(error),
    );
    expect(refusal).toMatch(/67108865.*67108864/);
  } finally {
    await rm(large, { recursive: true });
  }
});

it("allows 5000 files and refuses file 5001 with the measured count", async () => {
  const many = await mkdtemp(join(folder, "many-"));
  try {
    for (let index = 0; index < 5000; index += 1)
      await writeFile(join(many, `${String(index)}.txt`), "");
    expect((await loadDocs(many))?.files.size).toBe(5000);
    await writeFile(join(many, "extra.txt"), "");
    const refusal = await loadDocs(many).then(
      () => "accepted",
      (error: unknown) => String(error),
    );
    expect(refusal).toMatch(/5001.*5000/);
  } finally {
    await rm(many, { recursive: true });
  }
});

it("disables telemetry inside the docs image build stage", async () => {
  const dockerfile = await readFile("Dockerfile", "utf8");
  const stage = dockerfile.split("FROM pnpm AS docs\n")[1]?.split("\nFROM ")[0];
  expect(stage).toContain("ENV ASTRO_TELEMETRY_DISABLED=1");
});

it("refuses links at the root, directory and file, and unknown file types", async () => {
  const invalid = await mkdtemp(join(folder, "invalid-"));
  const link = join(folder, "linked");
  await symlink(invalid, link);
  await expect(loadDocs(link)).rejects.toThrow(link);
  await rm(link);
  for (const target of [invalid, join(folder, "index.html")]) {
    await symlink(target, join(invalid, "link.html"));
    await expect(loadDocs(invalid)).rejects.toThrow("link.html");
    await rm(join(invalid, "link.html"));
  }
  await writeFile(join(invalid, "source.ts"), "private source");
  await expect(loadDocs(invalid)).rejects.toThrow("source.ts");
});
