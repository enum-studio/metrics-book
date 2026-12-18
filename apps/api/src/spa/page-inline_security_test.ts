import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { pageReadRequest } from "@metrics-book/charts/page-queries";
import { datasetAttributes } from "../../test/project-catalog.js";
import {
  BASE,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { ANSWERED_FOR_HEADER } from "../access/reader-shape.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";
import { createAuthorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "../services/catalog.js";
import { createPageService } from "../services/pages.js";
import type { DatasetCatalog } from "../services/query.js";
import { loadSpa } from "./spa.js";
import { PAGE_INLINE_ID } from "./page-inline.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

// A person's page HTML carries the API's own answer to the app's request for
// the page's definition (page-inline.ts): asked in process with the
// browser's cookie, so it is decided, audited and refused exactly as that
// request is, and only a person's GET of a page gets it.

const INDEX =
  '<!doctype html><html><head><script type="module" src="/assets/index-a1b2c3d4.js"></script></head><body><div id="root"></div></body></html>';

function built(): string {
  const folder = mkdtempSync(join(tmpdir(), "mb-inline-"));
  mkdirSync(join(folder, "assets"));
  writeFileSync(join(folder, "index.html"), INDEX);
  writeFileSync(join(folder, "assets/index-a1b2c3d4.js"), "void 0;");
  return folder;
}

const HOSTILE = "</script><script>alert(1)</script><!--  ";
const page = (
  path: string,
  title: string,
  audience: "everyone" | string[],
): PageCatalog["pages"][number] => ({
  path,
  title,
  subtitle: "",
  parent: null,
  subpages: [],
  tab: title,
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  parameter: null,
  dimension: null,
  filters: ["period"],
  exports: ["present", "pdf"],
  csv: true,
  audience,
  sections: [{ blocks: [{ prose: { text: `Body of ${title}` } }] }],
});
const catalog: PageCatalog = {
  shell: {
    groups: [{ name: "Sales", pages: ["overview", "finance/margins"] }],
    filters: [{ name: "period", kind: "period", default: "last_30_days" }],
    exports: ["present", "pdf"],
    csv: true,
  },
  pages: [
    page("overview", "Overview", "everyone"),
    page("finance/margins", "Secret margins", ["finance_viewer"]),
    page("hostile", HOSTILE, "everyone"),
  ],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
const datasets: DatasetCatalog = {
  names: () => ["orders"],
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
};
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const authorizer = createAuthorizer(cerbosUrl());
const spa = loadSpa(built());

function application(
  auth: ReturnType<typeof build>["auth"],
  anonymous = false,
) {
  return createApp({
    pool,
    auth: anonymous
      ? {
          ...auth,
          anonymous: { version: 1, roles: ["viewer"] },
          anonymousLimits: createAnonymousLimits(undefined, () =>
            Promise.resolve({ bavail: 500, blocks: 1000 }),
          ),
        }
      : auth,
    logger,
    gitSha: "test",
    spa,
    pageService: createPageService({
      pages: catalog,
      pool,
      authorizer,
      catalog: datasets,
      catalogService: createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        catalog: datasets,
        pool,
        authorizer,
        audit,
      }),
      audit,
    }),
  });
}

afterAll(async () => {
  await migrator.query("delete from audit_event where resource_kind = 'page'");
  await auditPool.end();
});

/** The data block of an HTML answer, as the app parses it, or null. */
function carried(html: string): Record<string, unknown> | null {
  const open = `<script type="application/json" id="${PAGE_INLINE_ID}">`;
  const at = html.indexOf(open);
  if (at === -1) return null;
  const end = html.indexOf("</script>", at + open.length);
  return JSON.parse(html.slice(at + open.length, end)) as Record<
    string,
    unknown
  >;
}

const html = (
  app: ReturnType<typeof createApp>,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
) =>
  from(app, path, {
    method,
    headers: { accept: "text/html", ...headers },
  });

/** The person's page rows in the audit; /me is asked of the full test app. */
async function pageRows(account: ReturnType<typeof build>, cookie: string) {
  const me = (await body(
    await from(account.app, "/api/v1/me", { headers: { cookie } }),
  )) as { id: string };
  const { rows } = await migrator.query<{
    resource_id: string;
    decision: string;
  }>(
    "select resource_id, decision from audit_event where resource_kind = 'page' and principal_id = $1 order by at",
    [me.id],
  );
  return rows;
}

describe("a person's page HTML", () => {
  it("carries the API's own answer to the definition, once, with the read the app will send", async () => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    const before = await pageRows(built, cookie);
    const response = await html(app, "/pages/overview", { cookie });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    const inline = carried(text);
    expect(inline).not.toBeNull();
    // The block sits inside the body, after the app's script.
    expect(text.indexOf(`id="${PAGE_INLINE_ID}"`)).toBeGreaterThan(
      text.indexOf("<body>"),
    );
    expect(text.endsWith("</body></html>")).toBe(true);
    const fetched = await from(app, "/api/v1/pages/overview", {
      headers: { cookie, origin: BASE },
    });
    // Whom it was read for, as the API's own answer names it (x-answered-for).
    const reader = fetched.headers.get(ANSWERED_FOR_HEADER);
    expect(reader).toMatch(/^person:[^:]+:[0-9a-f]{16}$/);
    expect(inline).toEqual({
      path: "overview",
      status: 200,
      answer: await body(fetched),
      read: pageReadRequest({
        viewer: "person:any",
        interactive: true,
        filters: {},
        parameter: null,
      }),
      reader,
    });
    // One decision and one row for the HTML's definition, as for the app's
    // own request (the GET above made the second).
    const after = await pageRows(built, cookie);
    expect(after.slice(before.length)).toEqual([
      { resource_id: "page:overview", decision: "allow" },
      { resource_id: "page:overview", decision: "allow" },
    ]);
  });

  it("carries a hidden page's refusal exactly as the API answers it, and no read", async () => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    const before = await pageRows(built, cookie);
    const text = await (
      await html(app, "/pages/finance/margins", { cookie })
    ).text();
    const fetched = await from(app, "/api/v1/pages/finance%2Fmargins", {
      headers: { cookie, origin: BASE },
    });
    expect(fetched.status).toBe(404);
    expect(carried(text)).toEqual({
      path: "finance/margins",
      status: 404,
      answer: await body(fetched),
      reader: fetched.headers.get(ANSWERED_FOR_HEADER),
    });
    expect(text).not.toContain("Secret margins");
    const after = await pageRows(built, cookie);
    expect(after.slice(before.length)).toEqual([
      { resource_id: "page:finance/margins", decision: "deny" },
      { resource_id: "page:finance/margins", decision: "deny" },
    ]);
  });

  it("escapes a definition's text so it cannot end the block or run", async () => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    const text = await (await html(app, "/pages/hostile", { cookie })).text();
    expect(text).not.toContain("<script>alert(1)");
    expect(text).not.toContain("<!-- ");
    expect(text).not.toContain(" ");
    expect(text.match(/<\/script>/g)).toHaveLength(2);
    expect(carried(text)).toMatchObject({
      status: 200,
      answer: { title: HOSTILE },
    });
  });

  it("offers no read at an address with a query: its filters decide the body", async () => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    const inline = carried(
      await (
        await html(app, "/pages/overview?period=last_7_days", { cookie })
      ).text(),
    );
    expect(inline).toMatchObject({ path: "overview", status: 200 });
    expect(inline).not.toHaveProperty("read");
  });

  // A document another site opened reads its filters from the address that
  // site chose: its reads must never be compressed (http/compression.ts).
  it("is marked opened-here only when the person opened it, at an address with filters too", async () => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    for (const [site, marked] of [
      ["none", true],
      ["same-origin", true],
      ["cross-site", false],
      ["same-site", false],
    ] as const) {
      const text = await (
        await html(app, "/pages/overview?period=last_7_days", {
          cookie,
          "sec-fetch-site": site,
          "sec-fetch-mode": "navigate",
        })
      ).text();
      expect([site, /<html data-opened-here[\s>]/.test(text)]).toEqual([
        site,
        marked,
      ]);
    }
  });

  // The definition is asked for in process with the browser's own headers,
  // and a browser accepts compressed answers: the one the HTML carries as
  // text must still come back as text.
  it("carries the definition to a browser that accepts compressed answers", async () => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    for (const site of ["none", "same-origin"]) {
      const response = await html(app, "/pages/overview", {
        cookie,
        "sec-fetch-site": site,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "accept-encoding": "br",
      });
      expect(response.headers.get("content-encoding")).toBe("br");
      const text = brotliDecompressSync(
        Buffer.from(await response.arrayBuffer()),
      ).toString();
      const inline = carried(text);
      expect([site, inline]).toMatchObject([
        site,
        { path: "overview", status: 200 },
      ]);
      expect([site, typeof inline?.read]).toEqual([site, "string"]);
    }
  });

  it("asks for nothing on a HEAD, and carries nothing on any other screen", async () => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    const before = await pageRows(built, cookie);
    const head = await html(app, "/pages/overview", { cookie }, "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const home = await (await html(app, "/", { cookie })).text();
    expect(carried(home)).toBeNull();
    expect(await pageRows(built, cookie)).toEqual(before);
  });
});

describe("a page's HTML without a person's session", () => {
  it("is the sign-in redirect it always was, signed out or with a dead cookie", async () => {
    const built = build([]);
    const app = application(built.auth);
    for (const headers of [
      {},
      { cookie: "better-auth.session_token=junk" },
    ] as Record<string, string>[]) {
      const response = await html(app, "/pages/overview", headers);
      expect(response.status).toBe(302);
      expect(carried(await response.text())).toBeNull();
    }
  });

  it("carries nothing to the open demo: its HTML is shared and kept, as before", async () => {
    const built = build([]);
    const app = application(built.auth, true);
    const response = await html(app, "/pages/overview");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(carried(await response.text())).toBeNull();
  });

  it("carries nothing beside an Authorization header, whatever the cookie", async () => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    const before = await pageRows(built, cookie);
    for (const authorization of ["Bearer not-a-token", ""]) {
      const response = await html(app, "/pages/overview", {
        cookie,
        authorization,
      });
      expect(carried(await response.text()), authorization).toBeNull();
    }
    expect(await pageRows(built, cookie)).toEqual(before);
  });
});
