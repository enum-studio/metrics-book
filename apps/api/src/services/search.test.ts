import pg from "pg";
import { createHash } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createAuditLog } from "../audit/audit-log.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import {
  EmbeddingUnavailable,
  type QueryEmbedder,
} from "../embedding/embedder.js";
import { fakeEmbedder } from "../../test/fake-embedder.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { seedCatalog, type Fixture } from "../../test/catalog-fixture.js";
import { createRateLimiter } from "./rate-limit.js";
import type { CatalogPage } from "../access/page-catalog.js";
import { createSearchService, type SearchDeps } from "./search.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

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

const principal = (): Principal => {
  const id = `search-test-${crypto.randomUUID()}`;
  principals.push(id);
  return {
    kind: "person",
    id,
    roles: ["viewer"],
    attributes: {},
    via: "cli",
    client_id: "mb-cli",
  };
};
const dependencies = (
  embedder: QueryEmbedder | null,
  overrides: Partial<SearchDeps> = {},
) =>
  createSearchService({
    pool: {
      connect: () => fixture.pool.connect(),
      query: api.query.bind(api),
    },
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: fixture.datasetCatalog,
    reports: {
      names: () => [],
      attributes: () => Promise.resolve(null),
    },
    audit: createAuditLog(auditPool, api),
    limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
    embedder,
    ...overrides,
  });
const vector = (values: number[]) =>
  `[${values.concat(Array(1536 - values.length).fill(0)).join(",")}]`;

async function putSearchData(
  nodes: { id: string; text: string; embedding?: number[]; model?: string }[],
) {
  for (const node of nodes)
    await fixture.db.query(
      "update catalog_node set search_text = $2, embedding = $3::vector, embedding_model = $4, embedding_hash = $5 where id = $1",
      [
        node.id,
        node.text,
        node.embedding ? vector(node.embedding) : null,
        node.model ?? null,
        node.embedding
          ? createHash("sha256").update(node.id).digest("hex")
          : null,
      ],
    );
}

const about = (question: string, decision: string, action: string) => [
  Object.entries({ question, decision, action }).map(([section, text]) => ({
    section,
    name: section,
    origin: "core" as const,
    text,
  })),
];
const page = (
  path: string,
  title: string,
  rest: Partial<CatalogPage> = {},
): CatalogPage => ({
  path,
  title,
  parent: null,
  subpages: [],
  tab: title,
  subtitle: "The last 12 months.",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  parameter: null,
  dimension: null,
  filters: [],
  exports: [],
  csv: false,
  audience: "everyone",
  sections: [],
  ...rest,
});
const recruiting = about(
  "Where are we short of partners?",
  "The areas to recruit in next.",
  "Give each area to a manager.",
);
const PAGES = [
  page("partners/gaps", "Partner gaps", {
    about: recruiting,
    subpages: ["partners/gaps/by-city"],
    labels: ["partners"],
  }),
  // Its own answers are its parent's, as mb build writes them.
  page("partners/gaps/by-city", "By city", {
    parent: "partners/gaps",
    about: recruiting,
  }),
  page("sales/orders", "Late orders", {
    about: about(
      "Which orders wait?",
      "The orders to chase.",
      "Call the warehouse.",
    ),
  }),
  page("sales/plain", "Weekly sales"),
  page("guides/recruit", "Recruit partners in an area", { kind: "guide" }),
  // Only a section the project added: it asks no question.
  page("sales/agenda", "Numbers for the meeting", {
    subtitle: "What we go through each week.",
    about: [
      [
        {
          section: "agenda_item",
          name: "Agenda item",
          origin: "project",
          text: "Monday standup",
        },
      ],
    ],
  }),
];

describe("search over the reports", () => {
  const find = async (
    query: string,
    input: { kinds?: string[]; labels?: string[]; limit?: number } = {},
  ) =>
    dependencies(null, {
      pages: {
        shell: { groups: [], filters: [], exports: [], csv: true },
        pages: PAGES,
        record_types: [],
      },
    }).search(principal(), { query, kinds: ["page"], ...input });
  const ids = async (...asked: Parameters<typeof find>) =>
    (await find(...asked)).anchors.map(({ id }) => id);

  it("shows the subtitle of a report that asks no question, not a project's own section", async () => {
    const { anchors } = await find("monday standup");
    expect(anchors.map(({ id, summary }) => ({ id, summary }))).toEqual([
      { id: "page:sales/agenda", summary: "What we go through each week." },
    ]);
  });

  it("finds a report by a question in the reader's own words", async () => {
    const answer = await find("which area should we recruit in next");
    expect(answer.anchors).toEqual([
      {
        kind: "page",
        id: "page:partners/gaps",
        name: "Partner gaps",
        summary: "Where are we short of partners?",
        aliases: [],
        labels: ["partners"],
        score: 1 / 61,
        from_template: false,
      },
    ]);
    expect(answer.truncated).toBe(false);
  });

  it("needs half of the words, and both of two", async () => {
    // area, recruit, warehouse and tomorrow: two of four.
    expect(await ids("recruiting areas warehouse tomorrow")).toEqual([
      "page:partners/gaps",
    ]);
    expect(await ids("recruit tomorrow")).toEqual([]);
    expect(await ids("recruit areas")).toEqual(["page:partners/gaps"]);
    expect(await ids("which should we")).toEqual([]);
  });

  it("puts a report named exactly so first, with the score of an exact name", async () => {
    const answer = await find("late ORDERS");
    expect(answer.anchors[0]?.id).toBe("page:sales/orders");
    expect(answer.anchors[0]?.score).toBeGreaterThanOrEqual(1);
    expect(await ids("sales/plain")).toEqual(["page:sales/plain"]);
  });

  it("finds a sub page by its title and shows the subtitle without answers", async () => {
    expect(await ids("by city")).toEqual(["page:partners/gaps/by-city"]);
    expect((await find("weekly sales")).anchors[0]?.summary).toBe(
      "The last 12 months.",
    );
  });

  it("filters by label and kind, and says when more match", async () => {
    expect(await ids("recruit areas", { labels: ["sales"] })).toEqual([]);
    expect(await ids("recruit areas", { labels: ["partners"] })).toEqual([
      "page:partners/gaps",
    ]);
    expect(await ids("recruit areas", { kinds: ["metric"] })).toEqual([]);
    const cut = await find("orders recruit", { limit: 1 });
    expect(cut.anchors).toEqual([]);
    const two = await find("late area orders recruit", { limit: 1 });
    expect(two.anchors).toHaveLength(1);
    expect(two.truncated).toBe(true);
  });

  it.each(["' | & !", "back\\slash 'quoted'", "C:\\reports\\area"])(
    "reads %j as text, never as a search expression",
    async (query) => {
      expect(await ids(query)).toEqual([]);
    },
  );
});

describe("catalog search", () => {
  it("omits the Markdown heading from a dbt model's plain text summary", async () => {
    await fixture.db.query(
      "update catalog_node set description = $2, attrs = attrs - 'summary' where id = $1",
      [
        fixture.id.stg,
        "### Description\n\nOrders from <raw_orders>. More detail.",
      ],
    );
    const answer = await dependencies(null).search(principal(), {
      query: fixture.id.stg,
      kinds: ["model"],
    });
    expect(answer.anchors[0]?.summary).toBe("Orders from <raw_orders>.");
  });

  it("finds AOV's Definition aliases with the exact alias boost and no section label", async () => {
    await fixture.db.query(
      "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
      [
        fixture.id.netSales,
        JSON.stringify({
          aliases: ["AOV", "basket size"],
          summary:
            "The average net sales of one order. Also called AOV or basket size.",
        }),
      ],
    );
    for (const query of ["AOV", "basket size"]) {
      const answer = await dependencies(null).search(principal(), { query });
      expect(answer.anchors[0]?.id).toBe(fixture.id.netSales);
      expect(answer.anchors[0]?.score).toBeGreaterThanOrEqual(1);
      expect(answer.anchors[0]?.summary).toBe(
        "The average net sales of one order.",
      );
    }
  });

  it("ranks an exact name match ahead of a words-only match", async () => {
    const name = fixture.id.netSales.slice(
      fixture.id.netSales.lastIndexOf(".") + 1,
    );
    await putSearchData([
      {
        id: fixture.id.netSales,
        text: "unrelated",
        embedding: [1],
        model: "text-embedding-3-large",
      },
      { id: fixture.id.euSales, text: name },
    ]);
    const answer = await dependencies(fakeEmbedder()).search(principal(), {
      query: name,
    });
    expect(answer.anchors[0]?.id).toBe(fixture.id.netSales);
    expect(answer.mode).toBe("hybrid");
  });

  it("uses vector meaning to rank a synonym above words-only matches", async () => {
    const intended = [1, ...Array<number>(1535).fill(0)];
    await putSearchData([
      {
        id: fixture.id.netSales,
        text: "net revenue",
        embedding: intended,
        model: "text-embedding-3-large",
      },
      { id: fixture.id.euSales, text: "net revenue net revenue" },
      { id: fixture.id.template, text: "net revenue net revenue net revenue" },
    ]);
    expect(
      (await dependencies(null).search(principal(), { query: "net revenue" }))
        .anchors[0]?.id,
    ).toBe(fixture.id.euSales);
    const answer = await dependencies(fakeEmbedder(() => intended)).search(
      principal(),
      {
        query: "net revenue",
      },
    );
    expect(answer.mode).toBe("hybrid");
    expect(answer.anchors[0]?.id).toBe(fixture.id.netSales);
  });

  it("uses words mode with a notice when no key is set", async () => {
    const answer = await dependencies(null).search(principal(), {
      query: "revenue",
    });
    expect(answer.mode).toBe("words");
    expect(answer.notice).toMatch(/key/i);
  });

  it("falls back to words with a notice when the provider fails", async () => {
    await putSearchData([
      {
        id: fixture.id.netSales,
        text: "revenue",
        embedding: [1],
        model: "text-embedding-3-large",
      },
    ]);
    const embedder: QueryEmbedder = {
      provider: "openai",
      model: "text-embedding-3-large",
      embed: () =>
        Promise.reject(new EmbeddingUnavailable("openai", "request failed")),
    };
    const answer = await dependencies(embedder).search(principal(), {
      query: "revenue",
    });
    expect(answer.mode).toBe("words");
    expect(answer.notice).toMatch(/provider failed/i);
  });

  it("matches words only once the project's AI budget is used, and only with Ask AI on", async () => {
    await putSearchData([
      {
        id: fixture.id.netSales,
        text: "revenue",
        embedding: [1],
        model: "text-embedding-3-large",
      },
    ]);
    const embedder = fakeEmbedder(() => [1]);
    const embed = embedder.embed.bind(embedder);
    let sent = 0;
    embedder.embed = (text) => {
      sent += 1;
      return embed(text);
    };
    const daily = (microUsd: number) =>
      migrator.query(
        "update ask_in_search_limit set micro_usd=$1 where scope='project_day' and person_id is null",
        [microUsd],
      );
    await daily(0);
    try {
      const limited = await dependencies(embedder, { aiLimited: true }).search(
        principal(),
        { query: "revenue" },
      );
      expect(limited.mode).toBe("words");
      expect(limited.notice).toBe(
        "The project's AI budget is used up; search used words only.",
      );
      // Words still find it, behind the metric whose alias is "revenue".
      expect(limited.anchors.map((anchor) => anchor.id)).toContain(
        fixture.id.netSales,
      );
      expect(sent).toBe(0);
      const without = await dependencies(embedder).search(principal(), {
        query: "revenue",
      });
      expect(without.mode).toBe("hybrid");
      expect(sent).toBe(1);
    } finally {
      await daily(1_000_000);
    }
  });

  it("embeds only the start of a long search text where spend is limited", async () => {
    await putSearchData([
      {
        id: fixture.id.netSales,
        text: "revenue",
        embedding: [1],
        model: "text-embedding-3-large",
      },
    ]);
    const embedder = fakeEmbedder(() => [1]);
    const embed = embedder.embed.bind(embedder);
    const sent: number[] = [];
    embedder.embed = (text) => {
      sent.push(Array.from(text).length);
      return embed(text);
    };
    const query = `revenue ${"å".repeat(2000)}`;
    await dependencies(embedder, { aiLimited: true }).search(principal(), {
      query,
    });
    await dependencies(embedder).search(principal(), { query });
    expect(sent).toEqual([500, 2008]);
  });

  it("embeds the words of a text that starts with a long run of spaces", async () => {
    await putSearchData([
      {
        id: fixture.id.netSales,
        text: "revenue",
        embedding: [1],
        model: "text-embedding-3-large",
      },
    ]);
    const embedder = fakeEmbedder(() => [1]);
    const embed = embedder.embed.bind(embedder);
    const sent: string[] = [];
    embedder.embed = (text) => {
      sent.push(text);
      return embed(text);
    };
    await dependencies(embedder, { aiLimited: true }).search(principal(), {
      query: `${" ".repeat(600)}revenue \n\n  by month`,
    });
    expect(sent).toEqual(["revenue by month"]);
  });

  it("leaves nodes marked unsearchable out, even for an exact id", async () => {
    await fixture.db.query(
      "update catalog_node set search_text = 'private name', attrs = attrs || '{\"searchable\": false}'::jsonb where id = $1",
      [fixture.id.netSales],
    );
    const answer = await dependencies(null).search(principal(), {
      query: fixture.id.netSales,
    });
    expect(answer.anchors.map((anchor) => anchor.id)).not.toContain(
      fixture.id.netSales,
    );
  });

  it("ranks an installed template metric with project items", async () => {
    await putSearchData([
      { id: fixture.id.netSales, text: "turnover" },
      { id: fixture.id.euSales, text: "turnover turnover" },
      { id: fixture.id.template, text: "turnover turnover turnover" },
    ]);
    await fixture.db.query(
      "update catalog_node set template = $2, attrs = attrs || jsonb_build_object('aliases', $3::jsonb) where id = $1",
      [fixture.id.netSales, "test@1", JSON.stringify(["turnover"])],
    );
    const service = dependencies(null);
    for (const include_templates of [false, true]) {
      const answer = await service.search(principal(), {
        query: "turnover",
        include_templates,
      });
      // Installed from a template, so it says so as the catalog does; it still
      // ranks with project items because it is not a library item.
      expect(answer.anchors[0]).toMatchObject({
        id: fixture.id.netSales,
        from_template: true,
      });
      expect(answer.anchors[1]).toMatchObject({
        id: fixture.id.euSales,
        from_template: false,
      });
      expect(answer.anchors.map((hit) => hit.id)).toEqual([
        fixture.id.netSales,
        fixture.id.euSales,
        ...(include_templates ? [fixture.id.template] : []),
      ]);
    }
  });

  it.each([null, "test@1"])(
    "gates a library item with template metadata %j unless requested or no own item matched",
    async (template) => {
      await fixture.db.query(
        "update catalog_node set template = $2 where id = $1",
        [fixture.id.template, template],
      );
      await putSearchData([
        { id: fixture.id.netSales, text: "turnover" },
        { id: fixture.id.template, text: "turnover" },
      ]);
      const service = dependencies(null);
      const own = await service.search(principal(), { query: "turnover" });
      expect(own.anchors.map((hit) => hit.id)).not.toContain(
        fixture.id.template,
      );
      const included = await service.search(principal(), {
        query: "turnover",
        include_templates: true,
      });
      expect(
        included.anchors.find((hit) => hit.id === fixture.id.template)
          ?.from_template,
      ).toBe(true);
      await putSearchData([{ id: fixture.id.netSales, text: "unrelated" }]);
      const templateOnly = await service.search(principal(), {
        query: "turnover",
      });
      expect(
        templateOnly.anchors.find((hit) => hit.id === fixture.id.template)
          ?.from_template,
      ).toBe(true);
    },
  );

  it("ignores a stored vector from another model", async () => {
    await putSearchData([
      {
        id: fixture.id.netSales,
        text: "turnover",
        embedding: [1],
        model: "other-model",
      },
      { id: fixture.id.euSales, text: "revenue" },
    ]);
    const answer = await dependencies(fakeEmbedder(() => [1])).search(
      principal(),
      { query: "revenue" },
    );
    expect(answer.anchors.map((hit) => hit.id)).not.toContain(
      fixture.id.netSales,
    );
  });

  it("refuses limits above 50", async () => {
    const caller = principal();
    await expect(
      dependencies(null).search(caller, { query: "revenue", limit: 51 }),
    ).rejects.toMatchObject({ code: "invalid_limit" });
    const logged = await migrator.query<{ count: string }>(
      "select count(*)::text as count from audit_event where principal_id = $1 and resource_id = 'search'",
      [caller.id],
    );
    expect(logged.rows[0]?.count).toBe("1");
  });

  it.each(["missing", "unfinished"])(
    "audits a generic 503 for a %s sync",
    async (state) => {
      await fixture.db.query("delete from catalog_sync");
      if (state === "unfinished")
        await fixture.db.query(
          "insert into catalog_sync (git_sha, status) values ($1, 'passed')",
          [fixture.gitSha],
        );
      const caller = principal();
      await expect(
        dependencies(null).search(caller, { query: "revenue" }),
      ).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
        message:
          "The api cannot decide or record this request right now. Retry in a few seconds.",
      });
      expect(
        (
          await migrator.query(
            "select decision, status from audit_event where principal_id = $1",
            [caller.id],
          )
        ).rows,
      ).toEqual([{ decision: "deny", status: "unavailable" }]);
    },
  );

  it.each([{ query: "revenue", limit: 51 }, { query: "" }])(
    "authorizes and audits invalid input %j once",
    async (input) => {
      const authorizer = createAuthorizer(cerbosUrl());
      const called = vi.spyOn(authorizer, "authorize");
      const caller = principal();
      await expect(
        dependencies(null, { authorizer }).search(caller, input),
      ).rejects.toMatchObject({ status: 400 });
      expect(called).toHaveBeenCalledOnce();
      expect(
        (
          await migrator.query(
            "select decision from audit_event where principal_id = $1",
            [caller.id],
          )
        ).rows,
      ).toEqual([{ decision: "deny" }]);
    },
  );

  it.each([{ query: "revenue" }, { query: "", limit: 51 }])(
    "fails authorization before spending or refusing %j",
    async (input) => {
      const embedder = fakeEmbedder();
      const called = vi.spyOn(embedder, "embed");
      const caller = principal();
      await expect(
        dependencies(embedder, {
          authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
        }).search(caller, input),
      ).rejects.toMatchObject({ status: 503, code: "unavailable" });
      expect(called).not.toHaveBeenCalled();
      expect(
        (
          await migrator.query(
            "select decision, status from audit_event where principal_id = $1",
            [caller.id],
          )
        ).rows,
      ).toEqual([{ decision: "deny", status: "unavailable" }]);
    },
  );

  it("uses words without calling the provider when eligible documents lack this model", async () => {
    const embedder = fakeEmbedder();
    const called = vi.spyOn(embedder, "embed");
    await putSearchData([
      {
        id: fixture.id.netSales,
        text: "revenue",
        embedding: [1],
        model: "old-model",
      },
    ]);
    const answer = await dependencies(embedder).search(principal(), {
      query: "revenue",
    });
    expect(answer.mode).toBe("words");
    expect(answer.notice).toMatch(/documents.*not embedded/i);
    expect(called).not.toHaveBeenCalled();
  });

  it.each([undefined, ["dimension"], ["term", "dimension"]])(
    "finds ordinary dimensions with kinds %j",
    async (kinds) => {
      await fixture.db.query(
        "update catalog_node set attrs = '{}'::jsonb where id = $1",
        [fixture.id.channel],
      );
      const answer = await dependencies(null).search(principal(), {
        query: fixture.id.channel,
        ...(kinds && { kinds }),
      });
      expect(answer.anchors.map((hit) => hit.id)).toContain(fixture.id.channel);
      const terms = await dependencies(null).search(principal(), {
        query: fixture.id.channel,
        kinds: ["term"],
      });
      expect(terms.anchors).toEqual([]);
    },
  );

  it("caps forty word matches at thirty without a vector pool", async () => {
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets, search_text) select $1 || series::text, 'dbt_column', 'mart', series::text, $2::text[], 'poolword' from generate_series(1, 40) series",
      [`dbt_column:${fixture.prefix}_pool.`, [fixture.sales]],
    );
    const answer = await dependencies(null).search(principal(), {
      query: "poolword",
      limit: 50,
    });
    expect(answer.anchors).toHaveLength(30);
    expect(answer).toHaveProperty("truncated", true);
    expect(answer.anchors.map((hit) => hit.score)).toEqual(
      Array.from({ length: 30 }, (_, index) => 1 / (61 + index)),
    );
  });

  it("keeps a project match ahead of thirty-one stronger templates", async () => {
    await putSearchData([{ id: fixture.id.netSales, text: "templatepool" }]);
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, template, search_text) select $1 || series::text, 'metric', 'semantic', series::text, 'test@1', 'templatepool templatepool templatepool' from generate_series(1, 31) series",
      [`template:${fixture.prefix}@1/metric:test.`],
    );
    const answer = await dependencies(null).search(principal(), {
      query: "templatepool",
    });
    expect(answer.anchors.map((hit) => hit.id)).toEqual([fixture.id.netSales]);
    const included = await dependencies(null).search(principal(), {
      query: "templatepool",
      include_templates: true,
    });
    expect(included.anchors[0]?.id).toBe(fixture.id.netSales);
    expect(included.anchors.slice(1).every((hit) => hit.from_template)).toBe(
      true,
    );
  });

  it.each([false, true])(
    "records billed usage and the final mode when provider failure is %s",
    async (failed) => {
      await putSearchData([
        {
          id: fixture.id.netSales,
          text: "revenue",
          embedding: [1],
          model: "text-embedding-3-large",
        },
      ]);
      const client = await api.connect();
      const caller = principal();
      try {
        await client.query("begin");
        const embedder = fakeEmbedder(() => [1], { cached: false, tokens: 8 });
        if (failed)
          embedder.embed = () =>
            Promise.reject(
              new EmbeddingUnavailable("openai", "failed", 200, {
                tokens: 8,
                tokens_estimated: false,
                duration_ms: 7,
              }),
            );
        const answer = await dependencies(embedder, {
          pool: {
            connect: () => fixture.pool.connect(),
            query: client.query.bind(client),
          },
        }).search(caller, { query: "revenue" });
        expect(answer.mode).toBe(failed ? "words" : "hybrid");
        if (failed) expect(answer.notice).toMatch(/provider failed/i);
        expect(
          (
            await client.query(
              "select provider, purpose, tokens, cost_micro_usd::text as cost, duration_ms from embedding_usage where xmin = pg_current_xact_id()::text::xid",
            )
          ).rows,
        ).toEqual([
          {
            provider: "openai",
            purpose: "query",
            tokens: 8,
            cost: "2",
            duration_ms: 7,
          },
        ]);
        expect(
          (
            await migrator.query(
              "select decision, status, reason from audit_event where principal_id = $1",
              [caller.id],
            )
          ).rows,
        ).toEqual([
          {
            decision: "allow",
            status: failed ? "words" : "hybrid",
            reason: failed ? "provider_failed" : null,
          },
        ]);
      } finally {
        await client.query("rollback");
        client.release();
      }
    },
  );

  it.each(["success", "provider_failed", "search_failed"])(
    "records billed usage with one shared pool slot on %s",
    async (outcome) => {
      const bounded = new pg.Pool({
        connectionString: roleUrl("migrator"),
        max: 1,
        connectionTimeoutMillis: 2000,
        statement_timeout: 5000,
        query_timeout: 6000,
      });
      const caller = principal();
      try {
        // Session-local copies keep committed seed and usage out of other tests.
        await bounded.query(
          "create temporary table catalog_node (like public.catalog_node including all)",
        );
        await bounded.query(
          "create temporary table catalog_sync (like public.catalog_sync including all)",
        );
        await bounded.query(
          "create temporary table embedding_usage (like public.embedding_usage including all)",
        );
        await bounded.query(
          "insert into catalog_sync (git_sha, status, finished_at) values ($1, 'passed', now())",
          [fixture.gitSha],
        );
        await bounded.query(
          "insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs, search_text, embedding, embedding_model, embedding_hash) values ($1, 'metric', 'semantic', 'revenue', $2, $3::text[], $4::jsonb, 'revenue', $5::vector, 'text-embedding-3-large', repeat('a', 64))",
          [
            fixture.id.netSales,
            fixture.sales,
            [fixture.sales],
            JSON.stringify(
              outcome === "search_failed" ? { aliases: [42] } : {},
            ),
            vector([1]),
          ],
        );
        const embedder = fakeEmbedder(() => [1], { cached: false, tokens: 8 });
        if (outcome === "provider_failed")
          embedder.embed = () =>
            Promise.reject(
              new EmbeddingUnavailable("openai", "failed", 200, {
                tokens: 8,
                tokens_estimated: false,
                duration_ms: 7,
              }),
            );
        const called = vi.spyOn(embedder, "embed");
        const request = dependencies(embedder, { pool: bounded }).search(
          caller,
          { query: "revenue" },
        );
        if (outcome === "search_failed")
          await expect(request).rejects.toMatchObject({
            status: 503,
            code: "unavailable",
          });
        else {
          const answer = await request;
          expect(answer.mode).toBe(outcome === "success" ? "hybrid" : "words");
          expect(answer.anchors.map((hit) => hit.id)).toEqual([
            fixture.id.netSales,
          ]);
          if (outcome === "provider_failed")
            expect(answer.notice).toMatch(/provider failed/i);
        }
        expect(called).toHaveBeenCalledOnce();
        expect(
          (
            await bounded.query(
              "select provider, purpose, tokens, cost_micro_usd::text as cost, duration_ms from embedding_usage",
            )
          ).rows,
        ).toEqual([
          {
            provider: "openai",
            purpose: "query",
            tokens: 8,
            cost: "2",
            duration_ms: 7,
          },
        ]);
        expect(
          (
            await migrator.query(
              "select decision, status, reason from audit_event where principal_id = $1",
              [caller.id],
            )
          ).rows,
        ).toEqual([
          {
            decision: outcome === "search_failed" ? "deny" : "allow",
            status:
              outcome === "success"
                ? "hybrid"
                : outcome === "provider_failed"
                  ? "words"
                  : "unavailable",
            reason:
              outcome === "success"
                ? null
                : outcome === "provider_failed"
                  ? "provider_failed"
                  : "unavailable",
          },
        ]);
      } finally {
        await bounded.end();
      }
    },
  );
});
