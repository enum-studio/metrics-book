import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { asks, blockPage } from "../../test/search-block-pages.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogPage, PageCatalog } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import { createRateLimiter } from "./rate-limit.js";
import { createPageService } from "./pages.js";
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
const searching = (
  pages: CatalogPage[],
  {
    authorizer = createAuthorizer(cerbosUrl()),
    connect = () => fixture.pool.connect(),
    value_names,
    logger,
  }: {
    authorizer?: Authorizer;
    connect?: Fixture["pool"]["connect"];
    value_names?: PageCatalog["value_names"];
    logger?: Logger;
  } = {},
) =>
  createSearchService({
    pool: { connect, query: api.query.bind(api) },
    authorizer,
    catalog: fixture.datasetCatalog,
    reports: { names: () => [], attributes: () => Promise.resolve(null) },
    pages: {
      shell: { groups: [], filters: [], exports: [], csv: true },
      pages,
      record_types: [],
      ...(value_names && { value_names }),
    },
    ...(logger && { logger }),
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

/** Cerbos as it is, with these answers put in place of two of its decisions. */
const deciding = ({
  unmask = false,
  noQuery = [],
}: {
  unmask?: boolean | "down";
  noQuery?: string[];
}): Authorizer => {
  const real = createAuthorizer(cerbosUrl());
  return {
    hasAdminPermission: real.hasAdminPermission,
    async authorize(who, action, resources, options) {
      if (resources.some(({ kind }) => kind === "policy_tag")) {
        if (unmask === "down") throw new Error("cerbos unreachable");
        return resources.map(() => unmask);
      }
      const answers = await real.authorize(who, action, resources, options);
      if (action !== "query") return answers;
      return answers.map(
        (yes, at) => yes && !noQuery.includes(resources[at]?.id ?? ""),
      );
    },
  };
};

/** The pool of the search, failing the one statement that holds `text`. */
const failing = (text: string) => async () => {
  const client = await fixture.pool.connect();
  return {
    query: (statement: string, values?: unknown[]) =>
      statement.includes(text)
        ? Promise.reject(new Error("canceling statement"))
        : client.query(statement, values),
    release: () => {
      client.release();
    },
  } as typeof client;
};

const netSales = () => ({
  dataset: fixture.sales,
  metric: `${fixture.prefix}_net_sales`,
});
const channel = () => `${fixture.prefix}_sales_m.channel`;
const audited = async (id: string) =>
  (
    await migrator.query<{
      decision: string;
      reason: string | null;
      after: unknown;
    }>(
      "select decision, reason, after from audit_event where principal_id = $1",
      [id],
    )
  ).rows;
const found = async (
  service: ReturnType<typeof searching>,
  who: ReturnType<typeof reader>,
  query: string,
) =>
  (await service.search(who, { query, kinds: ["block"] })).anchors.map(
    ({ name }) => name,
  );

describe("what a block is found by", () => {
  it("leaves out an alias or label that names something hidden", async () => {
    const hidden = `${fixture.prefix}_margin`;
    await fixture.db.query(
      "update catalog_node set label = $2, attrs = attrs || $3::jsonb where id = $1",
      [
        fixture.id.netSales,
        `Snark ${hidden}`,
        JSON.stringify({ aliases: ["quux takings", `vorpal ${hidden}`] }),
      ],
    );
    const service = searching([
      blockPage("sales/takings", "Takings", [
        { blocks: [{ trend: { title: "By day", metrics: [netSales()] } }] },
      ]),
    ]);
    const viewer = reader(["viewer"]);
    const admin = reader(["admin"]);
    for (const word of ["vorpal", "snark"]) {
      expect(await found(service, admin, word)).toEqual(["By day"]);
      expect(await found(service, viewer, word)).toEqual([]);
    }
    expect(await found(service, viewer, "quux")).toEqual(["By day"]);
  });

  it("reads other words for a value only from a dataset the caller may query", async () => {
    const page = blockPage("sales/channels", "Channels", [
      {
        blocks: [
          {
            trend: {
              title: "Takings by day",
              metrics: [netSales()],
              split: channel(),
            },
          },
          {
            table: {
              title: "Takings by channel",
              rows: channel(),
              columns: [netSales()],
              dataset: fixture.sales,
            },
          },
        ],
      },
    ]);
    const value_names = [
      {
        field: channel(),
        datasets: [fixture.sales],
        names: { web: "Webshop" },
        also_called: { web: ["Zorbshop"] },
      },
    ];
    const open = searching([page], { value_names });
    expect((await found(open, reader(["viewer"]), "zorbshop")).sort()).toEqual([
      "Takings by channel",
      "Takings by day",
    ]);
    // Describing the dataset is not enough, for the words or for its rows.
    const closed = searching([page], {
      value_names,
      authorizer: deciding({ noQuery: [fixture.sales] }),
    });
    const viewer = reader(["viewer"]);
    expect(await found(closed, viewer, "zorbshop")).toEqual([]);
    expect(await found(closed, viewer, "takings")).toEqual(["Takings by day"]);
  });
});

describe("a figure limited to a field the caller sees masked", () => {
  const tagged = async () => {
    const tag = fixture.prefix;
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, 'Identifies a person.',
         jsonb_build_object('name', $1::text, 'description', 'Identifies a person.',
           'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
           'not_examples', '[]'::jsonb, 'owner', null, 'mask', 'sha256',
           'aggregates', 'allowed'))`,
      [tag],
    );
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = $1",
      [fixture.id.channel, tag],
    );
    return blockPage("sales/split", "Split", [
      {
        blocks: [
          {
            kpi_tiles: {
              title: "Zorb split",
              about: asks("How much comes through zorb?"),
              metrics: [
                netSales(),
                {
                  ...netSales(),
                  label: "Only one",
                  where: [
                    { field: channel(), label: "Channel", values: ["web"] },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);
  };
  const masked = () => ({ unmasked: [], masked: [fixture.prefix] });

  it("takes the block's words with it, and the audit says what was masked", async () => {
    const page = await tagged();
    const seeing = reader(["viewer"]);
    const open = searching([page], {
      authorizer: deciding({ unmask: true }),
    });
    expect(await found(open, seeing, "zorb")).toEqual(["Zorb split"]);
    expect(await audited(seeing.id)).toEqual([
      {
        decision: "allow",
        reason: null,
        after: { unmasked: [fixture.prefix], masked: [] },
      },
    ]);

    const viewer = reader(["viewer"]);
    const closed = searching([page], { authorizer: deciding({}) });
    expect(await found(closed, viewer, "zorb")).toEqual([]);
    expect(await audited(viewer.id)).toEqual([
      { decision: "allow", reason: null, after: masked() },
    ]);
  });

  it.each([
    [
      "Cerbos cannot decide the tag",
      () => ({ authorizer: deciding({ unmask: "down" as const }) }),
    ],
    [
      "the tags cannot be read",
      () => ({ connect: failing("where masking is not null") }),
    ],
  ])("is left out, logged and audited when %s", async (_, broken) => {
    const page = await tagged();
    const warn = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    const service = searching([page], {
      authorizer: deciding({ unmask: true }),
      ...broken(),
      logger,
    });
    const viewer = reader(["viewer"]);
    expect(await found(service, viewer, "zorb")).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "limited figures left out of search",
      expect.anything(),
    );
    expect(await audited(viewer.id)).toEqual([
      { decision: "allow", reason: "figures_undecided", after: null },
    ]);
  });

  it("says what was masked on the audit row of a search that then fails", async () => {
    const service = searching([await tagged()], {
      authorizer: deciding({}),
      connect: failing("as block(n int"),
    });
    const viewer = reader(["viewer"]);
    await expect(found(service, viewer, "zorb")).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await audited(viewer.id)).toEqual([
      { decision: "deny", reason: "unavailable", after: masked() },
    ]);
  });
});

/** The page service over the same pages; only what a page's blocks need is real. */
const serving = (pages: CatalogPage[]) =>
  createPageService({
    pages: {
      shell: { groups: [], filters: [], exports: [], csv: true },
      pages,
      actions: [],
      record_types: [],
      goals: [],
    } as unknown as PageCatalog,
    pool: api,
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: fixture.datasetCatalog,
    catalogService: {
      catalogTree: () => Promise.resolve({ domains: [] }),
      pageMetricDescriptors: () => Promise.resolve({}),
      drawnMetrics: () => Promise.resolve({}),
      pageDescriptions: () => Promise.resolve({ metrics: {}, dimensions: {} }),
      pageDataFreshness: () => Promise.resolve({}),
    },
    audit: createAuditLog(auditPool, api),
    logger: { warn: () => undefined },
  } as unknown as Parameters<typeof createPageService>[0]);

describe("a block's key", () => {
  // A key is a hash of the metrics a block names. A key of the whole block
  // would let a reader test guesses about a metric they may not see.
  it("is of the block as the reader gets it, the same in a hit and on the page", async () => {
    const page = (hidden: string) =>
      blockPage("sales/keys", "Keys", [
        {
          blocks: [
            {
              table: {
                title: "Takings by channel",
                rows: channel(),
                columns: [
                  netSales(),
                  { dataset: fixture.finance, metric: hidden },
                ],
                dataset: fixture.sales,
              },
            },
          ],
        },
      ]);
    const keysFor = async (roles: string[], hidden: string) => {
      const who = reader(roles);
      const served = await serving([page(hidden)]).getPage(who, "sales/keys");
      const { anchors } = await searching([page(hidden)]).search(who, {
        query: "net sales channel",
        kinds: ["block"],
      });
      const [key] = served.block_keys?.[0] ?? [];
      expect(key).toMatch(/^[0-9a-f]{12}$/u);
      expect(anchors.map(({ id }) => id)).toEqual([
        `block:sales/keys/0.0-${key ?? ""}`,
      ]);
      return key;
    };

    const cut = await keysFor(["viewer"], "zephyr_margin");
    expect(await keysFor(["viewer"], "another_margin")).toBe(cut);
    const whole = await keysFor(["admin"], "zephyr_margin");
    expect(whole).not.toBe(cut);
    expect(await keysFor(["admin"], "another_margin")).not.toBe(whole);
  });
});

describe("blocks among other kinds", () => {
  it("are few, unless blocks are asked for alone", async () => {
    const page = blockPage("sales/many", "Many", [
      {
        blocks: ["by week", "by month", "by year"].map((when) =>
          block(fixture.sales, `Sales ${when}`, `How did we do ${when}?`),
        ),
      },
    ]);
    const found = async (kinds: ("block" | "metric")[]) => {
      const { anchors } = await searching([page]).search(reader(["viewer"]), {
        query: "sales",
        kinds,
      });
      return anchors.filter(({ kind }) => kind === "block").length;
    };
    expect(await found(["block"])).toBe(3);
    // The app's search names every kind, and two from one page are enough.
    expect(await found(["block", "metric"])).toBe(2);
  });
});

describe("a block that shares little with the question", () => {
  it("is found, and is not a strong match", async () => {
    const page = blockPage("sales/week", "Weekly sales", [
      { blocks: [block(fixture.sales, "Sales by week", "How did we do?")] },
    ]);
    const strong = async (query: string) => {
      const { anchors } = await searching([page]).search(reader(["viewer"]), {
        query,
        kinds: ["block"],
      });
      return anchors.map((hit) => hit.strong);
    };
    // One word of six.
    expect(await strong("zephyr margin of ferries near harbour sales")).toEqual(
      [false],
    );
    expect(await strong("sales by week")).toEqual([true]);
    // Both of two, or it is not the same question.
    expect(await strong("sales harbours")).toEqual([false]);
  });
});
