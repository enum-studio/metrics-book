import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { asks, blockPage } from "../../test/search-block-pages.js";
import { createAuthorizer } from "../access/authorize.js";
import type { CatalogPage } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createRateLimiter } from "./rate-limit.js";
import { createSearchService } from "./search.js";

// Blocks through the whole search, with Cerbos deciding the page and the
// datasets: a page the caller may not open answers as a page that is not there.

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
let fixture: Fixture;
const principals: string[] = [];
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
});
afterEach(async () => fixture.remove());
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await migrator.query(
    "delete from query_rate where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), api.end(), auditPool.end()]);
});

const reader = (roles: string[]) => {
  const principal = person(roles, "search-blocks-");
  principals.push(principal.id);
  return principal;
};
const block = (dataset: string, title: string, question: string) => ({
  trend: {
    title,
    about: asks(question),
    metrics: [{ dataset, metric: "net_sales" }],
  },
});
const searching = (pages: CatalogPage[]) =>
  createSearchService({
    pool: {
      connect: () => fixture.pool.connect(),
      query: api.query.bind(api),
    },
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: fixture.datasetCatalog,
    reports: { names: () => [], attributes: () => Promise.resolve(null) },
    pages: {
      shell: { groups: [], filters: [], exports: [], csv: true },
      pages,
      record_types: [],
    },
    audit: createAuditLog(auditPool, api),
    limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
    embedder: null,
  });

describe("blocks of pages the caller may not open", () => {
  it("answer as blocks that are not there", async () => {
    const open = blockPage("sales/week", "Weekly sales", [
      {
        blocks: [block(fixture.sales, "Sales by week", "How did we do?")],
      },
    ]);
    const closed = blockPage(
      "finance/close",
      "Month close",
      [
        {
          blocks: [
            block(fixture.sales, "Zephyr sales", "Where is the zephyr gap?"),
          ],
        },
      ],
      { audience: ["finance_viewer"] },
    );
    const viewer = reader(["viewer"]);
    for (const query of ["zephyr gap", "month close", "how did we do", "sales"])
      for (const kinds of [["block"], undefined]) {
        const input = { query, limit: 5, ...(kinds && { kinds }) };
        const answer = await searching([open, closed]).search(viewer, input);
        expect(answer).toEqual(await searching([open]).search(viewer, input));
        expect(JSON.stringify(answer)).not.toContain("Zephyr");
      }

    const found = await searching([open, closed]).search(reader(["admin"]), {
      query: "zephyr gap",
      kinds: ["block"],
    });
    expect(found.anchors.map(({ name, page }) => [name, page?.path])).toEqual([
      ["Zephyr sales", "finance/close"],
    ]);
  });

  it("leave out a block of a dataset the caller may not describe", async () => {
    const page = blockPage("sales/mixed", "Mixed", [
      {
        blocks: [
          block(fixture.sales, "Sales by week", "How did we do?"),
          block(fixture.finance, "Zephyr margin", "Where is the zephyr gap?"),
        ],
      },
    ]);
    // "how did we do" is all stop words, so the query names both blocks' words.
    const input = {
      query: "zephyr gap sales by week",
      kinds: ["block" as const],
    };
    const all = await searching([page]).search(reader(["admin"]), input);
    expect(all.anchors.map(({ name }) => name).sort()).toEqual([
      "Sales by week",
      "Zephyr margin",
    ]);
    const answer = await searching([page]).search(reader(["viewer"]), input);
    expect(answer.anchors.map(({ name }) => name)).toEqual(["Sales by week"]);
    expect(JSON.stringify(answer)).not.toMatch(/zephyr/iu);
  });
});
