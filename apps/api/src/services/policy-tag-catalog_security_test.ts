import { DEFAULT_UI } from "./ui.js";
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
import {
  type Fixture,
  person,
  seedCatalog,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { anonymousPrincipal } from "../access/anonymous.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { Report } from "../access/report-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";
import { CARRIER_LIST_LIMIT } from "./policy-tag-catalog.js";
import { createReportService } from "./reports.js";

// What the policy tag reads may say to whom: a tag's own words to everyone, and
// what carries it only as far as the catalog already shows it. Every decision
// is the shared Cerbos's, serving the shipped policies; finance is restricted.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const PREFIX = "policy-tags-";
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const cerbos = createAuthorizer(cerbosUrl());
const principals: string[] = [];
let fixture: Fixture;
let tag: string;

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  tag = `t${fixture.prefix}`;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs)
     values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, 'Identifies a person.',
       jsonb_build_object('name', $1::text, 'description', 'Identifies a person.',
         'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
         'not_examples', '["country"]'::jsonb, 'owner', 'privacy@example.com',
         'mask', 'sha256', 'aggregates', 'count_only'))`,
    [tag],
  );
});
afterEach(() => fixture.remove());
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[]) or (principal_kind = 'anonymous' and resource_id like 'policy_tag%')",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end(), accessPool.end()]);
});

const held = vi.fn(() =>
  Promise.resolve(["viewer", "finance_viewer", `${tag}_reader`, "ops_reader"]),
);
beforeEach(() => held.mockClear());

function service(authorizer: Authorizer = cerbos) {
  const audit = createAuditLog(auditPool, accessPool);
  return createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer,
    catalog: fixture.datasetCatalog,
    audit,
    reports: createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      reports: new Map<string, Report>(),
      catalog: fixture.datasetCatalog,
      authorizer,
      audit,
      projectRoot: process.cwd(),
    }),
    heldRoles: held,
  });
}

const who = (roles: string[]): Principal => {
  const principal = person(roles, PREFIX);
  principals.push(principal.id);
  return principal;
};
const visitor = () =>
  anonymousPrincipal({ version: 1, roles: ["viewer"] }, "api");

const give = (ids: string[], attrs: Record<string, unknown>) =>
  fixture.db.query(
    "update catalog_node set attrs = attrs || $2::jsonb where id = any($1::text[])",
    [ids, JSON.stringify(attrs)],
  );

async function read(principal: Principal) {
  const catalog = service();
  const listed = await catalog.listPolicyTags(principal);
  const shown = await catalog.getPolicyTag(principal, { name: tag });
  return {
    summary: listed.policy_tags.find((each) => each.name === tag),
    listed,
    shown,
    carriers: shown.carriers
      .map((each) => each.id ?? `measure:${each.parent.name}.${each.name}`)
      .sort(),
    text: JSON.stringify([
      listed.problems,
      listed.policy_tags.find((each) => each.name === tag),
      shown,
    ]),
  };
}

describe("what carries a policy tag", () => {
  beforeEach(async () => {
    const { id } = fixture;
    await give(
      [
        id.martSalesNet,
        id.customerKey,
        id.netSales,
        // finance only, in the restricted domain
        id.martFinanceCost,
        id.financeDimension,
        id.margin,
        // a finance-only field of a model sales sees
        id.restrictedKey,
        // reached by no dataset: hidden from everyone
        id.unused,
        // hidden in AML: kept out of every list
        id.custId,
      ],
      { policy_tags: [tag] },
    );
    await fixture.db.query(
      `insert into catalog_edge (child_id, parent_id, level, edge_type)
       values ($1, $2, 'column', 'contains')`,
      [id.martFinanceCost, id.martFinance],
    );
    await give([id.salesModel], {
      measure_policy_tags: { net_sum: [tag], plain: [] },
    });
    await give([id.financeModel], {
      measure_policy_tags: { margin_sum: [tag] },
    });
  });

  const sales = () => {
    const { id, prefix } = fixture;
    return [
      id.martSalesNet,
      id.customerKey,
      id.netSales,
      `measure:${prefix}_sales_m.net_sum`,
    ].sort();
  };
  const finance = () => {
    const { id, prefix } = fixture;
    return [
      id.martFinanceCost,
      id.financeDimension,
      id.margin,
      id.restrictedKey,
      `measure:${prefix}_fin_m.margin_sum`,
    ].sort();
  };
  const hiddenNames = () => [
    fixture.finance,
    "margin",
    "fct_finance",
    "restricted_key",
    "unused",
    "cust_id",
  ];

  it("is counted and named only as far as the reader's datasets go", async () => {
    for (const principal of [
      who(["viewer"]),
      who(["sales_viewer"]),
      visitor(),
    ]) {
      const seen = await read(principal);
      const name = `${principal.kind} ${principal.roles.join()}`;
      expect(seen.carriers, name).toEqual(sales());
      expect(seen.summary?.counts, name).toEqual({
        columns: 1,
        fields: 2,
        metrics: 1,
      });
      expect(seen.shown.counts, name).toEqual(seen.summary?.counts);
      for (const hidden of hiddenNames())
        expect(seen.text, `${name}: ${hidden}`).not.toContain(hidden);
      for (const carrier of seen.shown.carriers)
        for (const dataset of carrier.datasets)
          expect([fixture.sales, fixture.eu]).toContain(dataset);
      expect(seen.shown.truncated).toBe(false);
    }
  });

  it("includes a restricted domain for its own readers and for an admin", async () => {
    // A finance reader sees finance alone. The field sits in a model only
    // sales reads, so without that model it stays out.
    const reader = await read(who(["finance_viewer"]));
    expect(reader.carriers).toEqual(
      finance().filter((each) => each !== fixture.id.restrictedKey),
    );
    expect(reader.text).not.toContain("fct_sales");
    const admin = await read(who(["admin"]));
    expect(admin.carriers).toEqual([...sales(), ...finance()].sort());
    expect(admin.summary?.counts).toEqual({
      columns: 2,
      fields: 5,
      metrics: 2,
    });
    // Reached by no dataset, or hidden in AML: not even an admin's list.
    expect(admin.text).not.toContain(fixture.id.unused);
    expect(admin.text).not.toContain(fixture.id.custId);
  });

  it("tells someone with no role which tags exist and nothing of what carries them", async () => {
    const seen = await read(who([]));
    expect(seen.summary).toMatchObject({
      description: "Identifies a person.",
      mask: "sha256",
      aggregates: "count_only",
      masked: true,
      counts: { columns: 0, fields: 0, metrics: 0 },
      problem_count: 0,
    });
    expect(seen.carriers).toEqual([]);
    expect(seen.text).not.toContain(fixture.sales);
  });

  it("lists at most the limit and says it cut, with the counts whole", async () => {
    const many = CARRIER_LIST_LIMIT + 3;
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs)
       select 'metric:' || $1 || '.many_' || n, 'metric', 'semantic', 'many_' || n, $1,
              array[$1::text], jsonb_build_object('policy_tags', jsonb_build_array($2::text))
         from generate_series(1, $3::int) n`,
      [fixture.sales, tag, many],
    );
    const seen = await read(who(["viewer"]));
    expect(seen.shown.carriers).toHaveLength(CARRIER_LIST_LIMIT);
    expect(seen.shown.truncated).toBe(true);
    expect(seen.shown.counts.metrics).toBe(many + 1);
    expect(seen.summary?.counts.metrics).toBe(many + 1);
  });
});

describe("what the catalog flagged", () => {
  it("keeps an upstream column the reader may not see out of the flag and its suggestion", async () => {
    const { id, prefix } = fixture;
    const origin = `${prefix}_fct_finance.cost`;
    const suggestion = `Run mb tags apply ${tag} ${prefix}_fct_sales.net, which reads ${origin}.`;
    await give([id.martSalesNet], {
      policy_tags_lineage_untagged: [tag],
      policy_tags_lineage: {
        [tag]: {
          code: "policy_tags.lineage_untagged",
          origin,
          suggestion,
          relations: [`${prefix}_fct_sales`],
        },
      },
    });
    const viewer = await read(who(["viewer"]));
    expect(viewer.shown.problems).toEqual([
      expect.objectContaining({
        id: id.martSalesNet,
        code: "policy_tags.lineage_untagged",
        tags: [tag],
        origin: null,
      }),
    ]);
    expect(viewer.summary?.problem_count).toBe(1);
    expect(viewer.text).not.toContain("fct_finance");
    const admin = await read(who(["admin"]));
    expect(admin.shown.problems[0]).toMatchObject({ origin, suggestion });
  });

  it("shows an upstream only when it is exactly something the reader sees, in every form the lineage check writes", async () => {
    const { id, prefix } = fixture;
    const flag = (origin: string, suggestion = `Fix ${origin}.`) =>
      give([id.martSalesNet], {
        policy_tags_lineage_untagged: [tag],
        policy_tags_lineage: {
          [tag]: {
            code: "policy_tags.lineage_untagged",
            origin,
            suggestion,
            relations: [`${prefix}_fct_sales`],
          },
        },
      });
    const hidden = `${prefix}_fct_finance`;
    for (const origin of [
      hidden,
      `${hidden}.*`,
      `dbt_model:${hidden}`,
      hidden.toUpperCase(),
      `${hidden}, whose SQL mb check cannot read`,
      `"warehouse"."marts"."${hidden}"`,
      // A relation no catalog node stands for: nobody can tell whose it is.
      '"warehouse"."private"."payroll_2026"',
      "payroll_2026",
    ]) {
      await flag(origin);
      for (const principal of [who(["viewer"]), visitor()]) {
        const { shown, text } = await read(principal);
        expect(shown.problems, origin).toHaveLength(1);
        expect(shown.problems[0]?.origin, origin).toBeNull();
        expect(text.toLowerCase(), origin).not.toContain("fct_finance");
        expect(text, origin).not.toContain("payroll");
      }
    }
    // A suggestion that names only this column stays, whatever the origin.
    await flag("payroll_2026", `mb tags apply ${tag} ${prefix}_fct_sales.net`);
    expect((await read(who(["viewer"]))).shown.problems[0]).toMatchObject({
      origin: null,
      suggestion: `mb tags apply ${tag} ${prefix}_fct_sales.net`,
    });
    // One that names a hidden model beside a visible origin does not.
    await flag(`${prefix}_fct_sales.net`, `Compare it with ${hidden}.`);
    const beside = await read(who(["viewer"]));
    expect(beside.shown.problems[0]?.origin).toBe(`${prefix}_fct_sales.net`);
    expect(beside.text).not.toContain("fct_finance");
    // dbt names a raw column by its source, the catalog by its schema, and
    // only one of the two starts with raw_.
    for (const origin of [
      `${prefix}_shop.orders.net`,
      `raw_${prefix}_shop.orders.net`,
    ]) {
      await flag(origin);
      expect(
        (await read(who(["viewer"]))).shown.problems[0],
        origin,
      ).toMatchObject({ origin, suggestion: `Fix ${origin}.` });
    }
  });

  it("lists a fallback field and an unfit mask with a suggestion, and none of a hidden field's", async () => {
    const { id } = fixture;
    await give([id.customerKey], {
      policy_tags: [tag],
      policy_tags_fallback: true,
    });
    await give([id.netSales], {
      policy_tags: [tag],
      policy_tags_unfit: [tag],
    });
    await give([id.margin], { policy_tags: [tag], policy_tags_unfit: [tag] });
    const { listed, text } = await read(who(["viewer"]));
    const mine = listed.problems.filter((each) => each.tags.includes(tag));
    expect(mine.map(({ id, code }) => [id, code])).toEqual([
      [id.customerKey, "policy_tags_fallback"],
      [id.netSales, "policy_tags_unfit"],
    ]);
    for (const each of mine) expect(each.suggestion.length).toBeGreaterThan(20);
    expect(text).not.toContain("margin");
  });

  it("leaves out a declassified column's reason that names something hidden, and shows any other", async () => {
    const { id, prefix } = fixture;
    await give([id.martFinanceNet], { declassified: { [tag]: "Hidden." } });
    // A source only finance reaches; its schema is raw_ and its name.
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, datasets)
       values ($1, 'source', 'source', $2, array[$3])`,
      [`source:${prefix}_payroll`, `${prefix}_payroll`, fixture.finance],
    );
    for (const reason of [
      `Summed by day, as in metric:${fixture.finance}.${prefix}_margin.`,
      `Hashed in ${prefix}_fct_finance with the project salt.`,
      `Hashed in ${prefix}_FCT_FINANCE.`,
      `Hashed in _${prefix}_fct_finance_, then summed.`,
      `Loaded from ${prefix}_payroll.`,
      `Loaded from raw_${prefix}_payroll.`,
    ]) {
      await give([id.martSalesNet], { declassified: { [tag]: reason } });
      for (const principal of [who(["viewer"]), visitor()]) {
        const { shown, summary, text } = await read(principal);
        expect(summary?.declassified_count).toBe(1);
        expect(shown.declassified, reason).toEqual([
          expect.objectContaining({
            id: id.martSalesNet,
            reason:
              "The reason names something you may not see, so it is left out.",
          }),
        ]);
        expect(text).not.toContain(fixture.finance);
        expect(text.toLowerCase()).not.toContain("fct_finance");
        expect(text).not.toContain("payroll");
        expect(shown.carriers).toEqual([]);
      }
      const admin = await read(who(["admin"]));
      expect(
        admin.shown.declassified.find((each) => each.id === id.martSalesNet)
          ?.reason,
      ).toBe(reason);
    }
    const plain = `A yearly total in ${prefix}_fct_sales, for nobody in particular.`;
    await give([id.martSalesNet], { declassified: { [tag]: plain } });
    expect(
      (await read(who(["viewer"]))).shown.declassified.map(
        ({ reason }) => reason,
      ),
    ).toEqual([plain]);
  });
});

describe("a flag outside the tag pages", () => {
  const reads = async (principal: Principal) => {
    const { id, sales } = fixture;
    const catalog = service();
    const trace = (
      node: string,
      level: "table" | "column",
      expanded: boolean,
    ) =>
      catalog.traceLineage(principal, {
        node,
        direction: "both",
        level,
        depth: 1,
        expanded,
        ...(expanded && { up_depth: 1, down_depth: 1 }),
      });
    return {
      "the model's columns": await trace(id.martSales, "table", false),
      "the expanded model": await trace(id.martSales, "table", true),
      "the column's own walk": await trace(id.martSalesNet, "column", false),
      "the column's expanded walk": await trace(
        id.martSalesNet,
        "column",
        true,
      ),
      "the dataset": await catalog.getDataset(principal, { name: sales }),
      "the metric": await catalog.getMetric(principal, {
        name: id.netSales.slice("metric:".length),
      }),
    };
  };
  /** Every flag an answer carries, wherever it sits. */
  const flagsIn = (value: unknown): Record<string, unknown>[] =>
    value === null || typeof value !== "object"
      ? []
      : Object.entries(value).flatMap(([key, each]) =>
          key === "policy_tags_lineage_untagged"
            ? (each as Record<string, unknown>[])
            : flagsIn(each),
        );

  it("names no model, table or column the reader may not see, and all of it to an admin", async () => {
    const { id, prefix } = fixture;
    for (const [origin, hidden] of [
      // A column of a model only finance reads, and that model as a whole.
      [`${prefix}_fct_finance.cost`, "fct_finance"],
      [`${prefix}_fct_finance`, "fct_finance"],
      // A finance column of a model and of a raw table everyone sees.
      [`${prefix}_stg_orders.cost`, "stg_orders.cost"],
      [`${prefix}_shop.orders.cost`, "shop.orders.cost"],
    ] as const) {
      const suggestion = `mb tags apply ${tag} ${origin} --downstream`;
      await give([id.martSalesNet, id.customerKey, id.netSales], {
        policy_tags_lineage_untagged: [tag],
        policy_tags_lineage: {
          [tag]: {
            code: "policy_tags.lineage_untagged",
            origin,
            suggestion,
            relations: [`${prefix}_fct_sales`],
          },
        },
      });
      for (const principal of [who(["viewer"]), visitor()])
        for (const [name, answer] of Object.entries(await reads(principal))) {
          const at = `${principal.kind}, ${name}, ${origin}`;
          const flags = flagsIn(answer);
          expect(flags.length, at).toBeGreaterThan(0);
          for (const flag of flags)
            expect(flag, at).toMatchObject({
              tag,
              code: "policy_tags.lineage_untagged",
              origin: null,
            });
          expect(JSON.stringify(answer), at).not.toContain(hidden);
        }
      for (const [name, answer] of Object.entries(
        await reads(who(["admin"])),
      )) {
        const at = `admin, ${name}, ${origin}`;
        const flags = flagsIn(answer);
        expect(flags.length, at).toBeGreaterThan(0);
        for (const flag of flags)
          expect(flag, at).toMatchObject({ tag, origin, suggestion });
      }
    }
  });

  it("keeps an upstream the reader sees, with its fix", async () => {
    const { id, prefix } = fixture;
    const origin = `${prefix}_stg_orders.net`;
    const suggestion = `mb tags apply ${tag} ${origin} --downstream`;
    await give([id.martSalesNet, id.customerKey, id.netSales], {
      policy_tags_lineage_untagged: [tag],
      policy_tags_lineage: {
        [tag]: {
          code: "policy_tags.lineage_untagged",
          origin,
          suggestion,
          relations: [`${prefix}_fct_sales`],
        },
      },
    });
    for (const [name, answer] of Object.entries(await reads(who(["viewer"]))))
      for (const flag of flagsIn(answer))
        expect(flag, name).toMatchObject({ origin, suggestion });
  });

  it("does not take a relation the catalog does not know for the visible model its name ends in", async () => {
    const { id, prefix } = fixture;
    // A seed `raw_stg_orders` beside the model `stg_orders`: only a raw
    // table's schema has that prefix in the catalog and not in dbt.
    const seed = `raw_${prefix}_stg_orders`;
    for (const [origin, relations] of [
      [`${seed}.net`, [`${prefix}_fct_sales`]],
      [seed, [`${prefix}_fct_sales`]],
      [`${prefix}_fct_sales.net`, [`${prefix}_fct_sales`, seed]],
    ] as const) {
      await give([id.martSalesNet, id.customerKey, id.netSales], {
        policy_tags_lineage_untagged: [tag],
        policy_tags_lineage: {
          [tag]: {
            code: "policy_tags.lineage_untagged",
            origin,
            suggestion: `mb tags apply ${tag} ${seed}.net --downstream`,
            relations,
          },
        },
      });
      for (const principal of [who(["viewer"]), visitor(), who(["admin"])])
        for (const [name, answer] of Object.entries({
          ...(await reads(principal)),
          "the tag's page": (await read(principal)).shown,
        }))
          expect(
            JSON.stringify(answer),
            `${principal.kind}, ${name}, ${origin}`,
          ).not.toContain(seed);
    }
  });

  it("names no upstream the catalog holds no node for, such as a snapshot, in a suggestion that lists it", async () => {
    const { id, prefix } = fixture;
    // The column and the origin are visible. The check could not trace the
    // column, so its suggestion lists everything the model reads.
    const origin = `${prefix}_fct_sales.net`;
    const flag = (parents: string[], relations?: unknown) =>
      give([id.martSalesNet, id.customerKey, id.netSales], {
        policy_tags_lineage_untagged: [tag],
        policy_tags_lineage: {
          [tag]: {
            code: "policy_tags.upstream_untagged",
            origin,
            suggestion: `Tag the column where the value enters, in ${parents.join(", ")}, with mb tags apply ${tag} <model>.<column>; or make ${prefix}_fct_sales's SQL traceable.`,
            ...(relations !== undefined && { relations }),
          },
        },
      });
    const seen = [`${prefix}_fct_sales`, `${prefix}_stg_orders`];
    for (const relations of [
      [...seen, "snapshot.shop.payroll_snapshot"],
      // Written by an older core, or in a shape nothing writes.
      undefined,
      null,
      "payroll_snapshot",
      [...seen, 7],
    ]) {
      await flag([`${prefix}_stg_orders`, "payroll_snapshot"], relations);
      // Nobody can tell whose the snapshot is, so an admin gets no name either.
      for (const principal of [who(["viewer"]), visitor(), who(["admin"])])
        for (const [name, answer] of Object.entries({
          ...(await reads(principal)),
          "the tag's page": (await read(principal)).shown,
        })) {
          const at = `${principal.kind} ${principal.roles.join()}, ${name}, ${JSON.stringify(relations)}`;
          expect(JSON.stringify(answer), at).toContain(origin);
          expect(JSON.stringify(answer), at).not.toContain("payroll");
        }
    }
    // Every relation it lists is one the reader sees: the fix stays.
    await flag([`${prefix}_stg_orders`], seen);
    for (const principal of [who(["viewer"]), visitor()])
      for (const [name, answer] of Object.entries(await reads(principal)))
        for (const each of flagsIn(answer))
          expect(each, name).toMatchObject({
            origin,
            suggestion: expect.stringContaining(
              `in ${prefix}_stg_orders, with`,
            ) as string,
          });
  });
});

describe("who sees the real values", () => {
  it("is Cerbos's answer for the reader and for each role, never worked out from a name", async () => {
    const viewer = await read(who(["viewer"]));
    expect(viewer.shown.masked).toBe(true);
    expect(viewer.summary?.masked).toBe(true);
    // Anyone signed in reads which roles unmask it: roles held now, and the
    // two the shipped policy names.
    expect(viewer.shown.readers).toEqual({
      roles: ["admin", `${tag}_reader`],
      truncated: false,
    });
    expect((await read(who([`${tag}_reader`]))).shown.masked).toBe(false);
    expect((await read(who(["admin"]))).shown.masked).toBe(false);
  });

  it("gives an anonymous reader no role, no owner and no read of who holds what", async () => {
    const { shown, text } = await read(visitor());
    expect(shown.readers).toBeNull();
    expect(shown.owner).toBeNull();
    expect(text).not.toContain("_reader");
    expect(text).not.toContain("privacy@example.com");
    expect(held).not.toHaveBeenCalled();
    expect(shown).toMatchObject({
      masked: true,
      applies_when: "At the source.",
      examples: ["email"],
      not_examples: ["country"],
    });
  });

  it("gives the owner's email only to a person's own browser session and mb, and a team name to everyone signed in", async () => {
    const session = { kind: "session" as const, id: "s1" };
    const grant = (id: string) => ({
      kind: "oauth" as const,
      id,
      sessionId: "s1",
      issuedAt: 0,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    const signedIn = (overrides: Partial<Principal>): Principal => ({
      ...who(["viewer"]),
      ...overrides,
    });
    const own = [
      signedIn({ via: "browser", client_id: null, connection: session }),
      signedIn({
        via: "api",
        client_id: "mb-cli",
        connection: grant("mb-cli"),
      }),
    ];
    const others = [
      signedIn({ via: "mcp", client_id: "c1", connection: grant("c1") }),
      signedIn({ via: "api", client_id: "app", connection: grant("app") }),
      signedIn({
        via: "api",
        client_id: "mb-cli",
        connection: { kind: "api_key", id: "k1" },
      }),
      signedIn({ kind: "service_account", via: "api", client_id: null }),
    ];
    for (const principal of own)
      expect((await read(principal)).shown.owner).toBe("privacy@example.com");
    for (const principal of others) {
      const { shown, text } = await read(principal);
      expect(shown.owner).toBeNull();
      expect(text).not.toContain("privacy@example.com");
    }
    await fixture.db.query(
      'update catalog_node set attrs = attrs || \'{"owner":"Privacy team"}\' where id = $1',
      [`policy_tag:${tag}`],
    );
    for (const principal of [...own, ...others])
      expect((await read(principal)).shown.owner).toBe("Privacy team");
    expect((await read(visitor())).shown.owner).toBeNull();
  });

  it("refuses a tag's page when a role cannot be decided, and never leaves it out silently", async () => {
    const down: Authorizer = {
      hasAdminPermission: cerbos.hasAdminPermission,
      authorize: (principal, action, resources, options) =>
        principal.id === "policy-tag-readers"
          ? Promise.reject(new Error("cerbos unreachable"))
          : cerbos.authorize(principal, action, resources, options),
    };
    await expect(
      service(down).getPolicyTag(who(["viewer"]), { name: tag }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("refuses the read when a tag cannot be decided, and never answers unmasked", async () => {
    const down: Authorizer = {
      hasAdminPermission: cerbos.hasAdminPermission,
      authorize: (principal, action, resources, options) =>
        resources.some((each) => each.kind === "policy_tag")
          ? Promise.reject(new Error("cerbos unreachable"))
          : cerbos.authorize(principal, action, resources, options),
    };
    const principal = who(["admin"]);
    for (const ask of [
      () => service(down).listPolicyTags(principal),
      () => service(down).getPolicyTag(principal, { name: tag }),
    ])
      await expect(ask()).rejects.toMatchObject({ status: 503 });
  });
});

it("answers an undeclared and an impossible name alike, and audits every read with its decision", async () => {
  const principal = who(["sales_viewer"]);
  const catalog = service();
  const refusal = async (name: string) =>
    catalog.getPolicyTag(principal, { name }).then(
      () => undefined,
      (error: unknown) => error,
    );
  const missing = await refusal("no_such_tag");
  expect(missing).toMatchObject({
    status: 404,
    code: "policy_tag_not_found",
  });
  expect(String(await refusal("Not A Tag"))).toBe(String(missing));
  await catalog.listPolicyTags(principal);
  await catalog.getPolicyTag(principal, { name: tag });
  const { rows } = await migrator.query<{
    resource_id: string;
    decision: string;
    after: { masked?: string[] } | null;
  }>(
    "select resource_id, decision, after from audit_event where principal_id = $1",
    [principal.id],
  );
  expect(
    rows.map(({ resource_id, decision }) => [resource_id, decision]),
  ).toEqual(
    expect.arrayContaining([
      ["policy_tag:no_such_tag", "deny"],
      ["policy_tags", "allow"],
      [`policy_tag:${tag}`, "allow"],
    ]),
  );
  expect(rows).toHaveLength(4);
  for (const row of rows.filter((each) => each.decision === "allow"))
    expect(row.after?.masked).toContain(tag);
});
