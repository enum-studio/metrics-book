import { DEFAULT_UI } from "./ui.js";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import {
  type Fixture,
  person,
  seedCatalog,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { Report } from "../access/report-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  datasetAnswer,
  lineageAnswer,
  metricAnswer,
} from "./catalog-shapes.js";
import { createCatalogService } from "./catalog.js";
import { createReportService } from "./reports.js";
import { ServiceError } from "./query.js";

// Per-caller masking of policy tags in the catalog: the dataset decision is
// pinned to the fixture's datasets, and every `policy_tag` decision goes to a
// Cerbos of its own that serves the shipped policies
// (docs/specs/2026-11-28-column-policy-tags-and-masking.md, decisions 3 and 6).
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const principals: string[] = [];

let policy: PolicyCerbos;
let tagAuthorizer: Authorizer;
let fixture: Fixture;

beforeAll(() => {
  policy = startCerbosPolicy({});
  tagAuthorizer = createAuthorizer(policy.url);
});
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
});
afterEach(async () => {
  await fixture.remove();
});
afterAll(async () => {
  policy.close();
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end(), accessPool.end()]);
});

const isTagAsk = (resources: readonly { kind: string }[]) =>
  resources.some((resource) => resource.kind === "policy_tag");

/** Datasets by name for the dataset decision; the real policy for tags. */
function authorizing(
  datasets: string[],
  onTags?: (count: number) => void,
  tagsDown = false,
): Authorizer {
  return {
    hasAdminPermission: tagAuthorizer.hasAdminPermission,
    authorize(who, action, resources, options) {
      if (isTagAsk(resources)) {
        onTags?.(resources.length);
        if (tagsDown) return Promise.reject(new Error("cerbos unreachable"));
        return tagAuthorizer.authorize(who, action, resources, options);
      }
      return Promise.resolve(
        resources.map((resource) => datasets.includes(resource.id)),
      );
    },
  };
}

function service(authorizer: Authorizer) {
  return createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    reports: createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      reports: new Map<string, Report>(),
      catalog: fixture.datasetCatalog,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, accessPool),
      projectRoot: process.cwd(),
    }),
    pool: fixture.pool,
    authorizer,
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, accessPool),
  });
}

const who = (roles: string[]) => {
  const principal = person(roles, "catalog-masking-");
  principals.push(principal.id);
  return principal;
};

/** Declares a tag with a sha256 mask, on the customer key and on net sales. */
async function tagCustomerKey() {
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
    `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = any($1::text[])`,
    [[fixture.id.customerKey, fixture.id.netSales], tag],
  );
}

const fieldOf = (answer: ReturnType<typeof datasetAnswer.parse>) =>
  answer.models
    .flatMap((model) => model.fields)
    .find((field) => field.name === "customer_key");

describe("catalog masking for the caller", () => {
  it("plans tables with the catalog's visible fields, keys and limits, and audits the same masking decisions", async () => {
    await tagCustomerKey();
    await fixture.db.query(
      `insert into catalog_node (id,kind,layer,name,dataset,datasets)
       select 'metric:' || $1 || '.measure_' || n, 'metric', 'semantic',
              'measure_' || n, $1, array[$1::text] from generate_series(1,201) n`,
      [fixture.sales],
    );
    const decisions: number[] = [];
    const catalog = service(
      authorizing([fixture.sales], (count) => decisions.push(count)),
    );
    const principal = who(["viewer"]);
    const name = { name: fixture.sales };
    const full = await catalog.getDataset(principal, name);
    const projection = await catalog.tableSchema(principal, name);
    expect(projection.truncated).toBe(true);
    expect(projection).toEqual({
      models: full.models.map(({ name, fields }) => ({
        name,
        fields: fields.map(({ name, primary_key }) => ({ name, primary_key })),
      })),
      dimensions: full.dimensions.map(({ name }) => ({ name })),
      metrics: full.metrics.map(({ name }) => ({ name })),
      truncated: full.truncated,
    });
    expect(decisions).toEqual([1, 1]);
    const audit = await migrator.query<{ after: unknown }>(
      "select after from audit_event where principal_id = $1 and action = 'describe' and decision = 'allow'",
      [principal.id],
    );
    expect(audit.rows.map(({ after }) => after)).toEqual([
      { unmasked: [], masked: [fixture.prefix] },
      { unmasked: [], masked: [fixture.prefix] },
    ]);
    for (const name of [fixture.finance, "missing_dataset"])
      await expect(
        catalog.tableSchema(principal, { name }),
      ).rejects.toMatchObject({ code: "dataset_not_found" });
  });

  it("tells a viewer a tagged field is masked, with the mask", async () => {
    await tagCustomerKey();
    const catalog = service(authorizing([fixture.sales]));

    const dataset = datasetAnswer.parse(
      await catalog.getDataset(who(["viewer"]), { name: fixture.sales }),
    );
    const metric = metricAnswer.parse(
      await catalog.getMetric(who(["viewer"]), { name: fixture.ask.netSales }),
    );

    const note = {
      name: fixture.prefix,
      description: "Identifies a person.",
      masked: true,
      mask: "sha256",
    };
    expect(fieldOf(dataset)?.policy_tags).toEqual([note]);
    expect(fieldOf(dataset)?.masked).toBe(true);
    expect(metric.policy_tags).toEqual([note]);
    expect(metric.masked).toBe(true);
  });

  it("tells a pii_reader and an admin the field is not masked", async () => {
    await tagCustomerKey();
    const catalog = service(authorizing([fixture.sales]));

    for (const roles of [[`${fixture.prefix}_reader`], ["admin"]]) {
      const dataset = datasetAnswer.parse(
        await catalog.getDataset(who(roles), { name: fixture.sales }),
      );
      const metric = metricAnswer.parse(
        await catalog.getMetric(who(roles), { name: fixture.ask.netSales }),
      );
      expect(fieldOf(dataset)?.policy_tags).toEqual([
        {
          name: fixture.prefix,
          description: "Identifies a person.",
          masked: false,
        },
      ]);
      expect(fieldOf(dataset)?.masked).toBe(false);
      expect(metric.masked).toBe(false);
    }
  });

  it("gives a caller who may not read the dataset no fields at all", async () => {
    await tagCustomerKey();
    const asked: number[] = [];
    const catalog = service(authorizing([], (count) => asked.push(count)));

    const error: unknown = await catalog
      .getDataset(who(["viewer"]), { name: fixture.sales })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(ServiceError);
    expect(asked).toEqual([]);
  });

  it("decides each tag once per request, however many fields carry it", async () => {
    await tagCustomerKey();
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = $1`,
      [fixture.id.channel, fixture.prefix],
    );
    const asked: number[] = [];
    await service(
      authorizing([fixture.sales], (count) => asked.push(count)),
    ).getDataset(who(["viewer"]), { name: fixture.sales });
    expect(asked).toEqual([1]);
  });

  it("decides only the tags the answer shows", async () => {
    await tagCustomerKey();
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = $1`,
      [fixture.id.custId, `${fixture.prefix}_hiddenonly`],
    );
    const asked: number[] = [];
    await service(
      authorizing([fixture.sales], (count) => asked.push(count)),
    ).getDataset(who(["viewer"]), { name: fixture.sales });
    // custId is a hidden field: its own tag is not asked of Cerbos.
    expect(asked).toEqual([1]);
  });

  it("reports deny for a tag whose mask does not fit, to a masked caller only", async () => {
    await tagCustomerKey();
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags_unfit', jsonb_build_array($2::text)) where id = any($1::text[])`,
      [[fixture.id.customerKey, fixture.id.netSales], fixture.prefix],
    );
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object(
         'measure_policy_tags', jsonb_build_object('total', jsonb_build_array($2::text)),
         'measure_policy_tags_unfit', jsonb_build_object('total', jsonb_build_array($2::text)))
       where id = $1`,
      [fixture.id.salesModel, fixture.prefix],
    );
    const catalog = service(authorizing([fixture.sales]));

    const seen = async (roles: string[]) => {
      const dataset = datasetAnswer.parse(
        await catalog.getDataset(who(roles), { name: fixture.sales }),
      );
      const metric = metricAnswer.parse(
        await catalog.getMetric(who(roles), { name: fixture.ask.netSales }),
      );
      const model = dataset.models.find(
        (each) => each.id === fixture.id.salesModel,
      );
      return [
        fieldOf(dataset)?.policy_tags?.[0],
        model?.measure_policy_tags?.total?.[0],
        metric.policy_tags?.[0],
      ];
    };

    for (const note of await seen(["viewer"]))
      expect(note).toMatchObject({ masked: true, mask: "deny" });
    for (const note of await seen(["admin"]))
      expect(note).toMatchObject({ masked: false });
  });

  it("reports a measure's tag masked for a viewer and clear for a reader", async () => {
    await tagCustomerKey();
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object(
         'measure_policy_tags', jsonb_build_object('total', jsonb_build_array($2::text)))
       where id = $1`,
      [fixture.id.salesModel, fixture.prefix],
    );
    const catalog = service(authorizing([fixture.sales]));
    const total = async (roles: string[]) =>
      datasetAnswer
        .parse(await catalog.getDataset(who(roles), { name: fixture.sales }))
        .models.find((each) => each.id === fixture.id.salesModel)
        ?.measure_policy_tags?.total;

    expect(await total(["viewer"])).toEqual([
      {
        name: fixture.prefix,
        description: "Identifies a person.",
        masked: true,
        mask: "sha256",
      },
    ]);
    for (const roles of [[`${fixture.prefix}_reader`], ["admin"]])
      expect(await total(roles)).toEqual([
        {
          name: fixture.prefix,
          description: "Identifies a person.",
          masked: false,
        },
      ]);
  });

  it("writes the tag decision on the describe audit row", async () => {
    await tagCustomerKey();
    const viewer = who(["viewer"]);
    await service(authorizing([fixture.sales])).getDataset(viewer, {
      name: fixture.sales,
    });
    const rows = await migrator.query<{ after: unknown }>(
      "select after from audit_event where principal_id = $1 and action = 'describe' and decision = 'allow'",
      [viewer.id],
    );
    expect(rows.rows.map((row) => row.after)).toEqual([
      { unmasked: [], masked: [fixture.prefix] },
    ]);
  });

  it("refuses the request when Cerbos cannot decide a tag", async () => {
    await tagCustomerKey();
    const error: unknown = await service(
      authorizing([fixture.sales], undefined, true),
    )
      .getDataset(who(["admin"]), { name: fixture.sales })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(ServiceError);
  });
});

describe("catalog lineage masking for the caller", () => {
  const walk = {
    node: "",
    direction: "both" as const,
    level: "table" as const,
    depth: 1,
  };
  const columnsOf = (answer: ReturnType<typeof lineageAnswer.parse>) => {
    // An expanded walk puts the columns on its root; a collapsed one on the
    // node itself.
    const node =
      answer.root ??
      answer.nodes.find(
        (each) => each.kind === "node" && each.id === fixture.id.stg,
      );
    return node && "columns" in node ? node.columns : undefined;
  };
  const trace = async (roles: string[], expanded: boolean) =>
    columnsOf(
      lineageAnswer.parse(
        await service(
          authorizing([fixture.sales, fixture.eu, fixture.finance]),
        ).traceLineage(who(roles), {
          ...walk,
          node: fixture.id.stg,
          expanded,
          ...(expanded && { up_depth: 1, down_depth: 0 }),
        }),
      ),
    );
  const tagStgNet = async (unfit = false) => {
    await tagCustomerKey();
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) || case when $3::boolean then jsonb_build_object('policy_tags_unfit', jsonb_build_array($2::text)) else '{}'::jsonb end where id = $1`,
      [fixture.id.stgNet, fixture.prefix, unfit],
    );
  };

  it.each([false, true])(
    "tells a viewer a column's tag is masked, expanded=%s",
    async (expanded) => {
      await tagStgNet();
      const column = (await trace(["viewer"], expanded))?.find(
        (each) => each.id === fixture.id.stgNet,
      );
      expect(column?.masked).toBe(true);
      expect(column?.policy_tags).toEqual([
        {
          name: fixture.prefix,
          description: "Identifies a person.",
          masked: true,
          mask: "sha256",
        },
      ]);
    },
  );

  it.each([false, true])(
    "shows every caller the lock and the fix of a column the lineage check flags, expanded=%s",
    async (expanded) => {
      // No declared tag: the catalog sync's lineage check flags the column.
      const origin = `${fixture.prefix}_shop.orders.net`;
      const suggestion = `mb tags apply ${fixture.prefix} ${origin} --downstream`;
      await fixture.db.query(
        `update catalog_node set attrs = attrs || $2::jsonb where id = $1`,
        [
          fixture.id.stgNet,
          JSON.stringify({
            policy_tags_lineage_untagged: [fixture.prefix],
            policy_tags_lineage: {
              [fixture.prefix]: {
                code: "policy_tags.lineage_untagged",
                origin,
                suggestion,
                relations: [`${fixture.prefix}_stg_orders`],
              },
            },
          }),
        ],
      );
      for (const roles of [["viewer"], ["admin"]]) {
        const column = (await trace(roles, expanded))?.find(
          (each) => each.id === fixture.id.stgNet,
        );
        expect(column?.policy_tags_lineage_untagged).toEqual([
          {
            tag: fixture.prefix,
            code: "policy_tags.lineage_untagged",
            origin,
            suggestion,
          },
        ]);
      }
    },
  );

  it.each([false, true])(
    "tells a reader and an admin the column is not masked, expanded=%s",
    async (expanded) => {
      await tagStgNet();
      for (const roles of [[`${fixture.prefix}_reader`], ["admin"]]) {
        const column = (await trace(roles, expanded))?.find(
          (each) => each.id === fixture.id.stgNet,
        );
        expect(column?.masked).toBe(false);
        expect(column?.policy_tags).toEqual([
          {
            name: fixture.prefix,
            description: "Identifies a person.",
            masked: false,
          },
        ]);
      }
    },
  );

  it.each([false, true])(
    "writes the tag decision on the trace's audit row, expanded=%s",
    async (expanded) => {
      await tagStgNet();
      const viewer = who(["viewer"]);
      await service(
        authorizing([fixture.sales, fixture.eu, fixture.finance]),
      ).traceLineage(viewer, {
        ...walk,
        node: fixture.id.stg,
        expanded,
        ...(expanded && { up_depth: 1, down_depth: 0 }),
      });
      const rows = await migrator.query<{ after: unknown }>(
        "select after from audit_event where principal_id = $1 and action = 'describe' and decision = 'allow'",
        [viewer.id],
      );
      expect(rows.rows.map((row) => row.after)).toEqual([
        { unmasked: [], masked: [fixture.prefix] },
      ]);
    },
  );

  it.each([false, true])(
    "reports deny for an unfit tag to a viewer, expanded=%s",
    async (expanded) => {
      await tagStgNet(true);
      const column = (await trace(["viewer"], expanded))?.find(
        (each) => each.id === fixture.id.stgNet,
      );
      expect(column?.policy_tags?.[0]).toMatchObject({
        masked: true,
        mask: "deny",
      });
    },
  );

  describe("on an upstream column node", () => {
    const tagRaw = async () => {
      await tagCustomerKey();
      await fixture.db.query(
        `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = $1`,
        [fixture.id.net, fixture.prefix],
      );
    };
    const upstream = async (
      principal: ReturnType<typeof who>,
      expanded: boolean,
    ) => {
      const answer = lineageAnswer.parse(
        await service(
          authorizing([fixture.sales, fixture.eu, fixture.finance]),
        ).traceLineage(principal, {
          node: fixture.id.stgNet,
          direction: "up",
          level: "column",
          depth: 1,
          expanded,
          ...(expanded && { up_depth: 1, down_depth: 0 }),
        }),
      );
      return answer.nodes
        .flatMap((entry) => (entry.kind === "group" ? entry.members : [entry]))
        .find((entry) => entry.id === fixture.id.net);
    };

    it.each([false, true])(
      "tells a viewer a raw column is masked and a reader it is not, expanded=%s",
      async (expanded) => {
        await tagRaw();
        const viewer = await upstream(who(["viewer"]), expanded);
        expect(viewer?.masked).toBe(true);
        expect(viewer?.policy_tags).toEqual([
          {
            name: fixture.prefix,
            description: "Identifies a person.",
            masked: true,
            mask: "sha256",
          },
        ]);
        const reader = await upstream(
          who([`${fixture.prefix}_reader`]),
          expanded,
        );
        expect(reader?.masked).toBe(false);
        expect(reader?.policy_tags?.[0]).toMatchObject({ masked: false });
      },
    );

    it.each([false, true])(
      "writes the upstream decision on the audit row, expanded=%s",
      async (expanded) => {
        await tagRaw();
        const viewer = who(["viewer"]);
        await upstream(viewer, expanded);
        const rows = await migrator.query<{ after: unknown }>(
          "select after from audit_event where principal_id = $1 and action = 'describe' and decision = 'allow'",
          [viewer.id],
        );
        expect(rows.rows.map((row) => row.after)).toEqual([
          { unmasked: [], masked: [fixture.prefix] },
        ]);
      },
    );

    it("decides each tag once for the whole answer", async () => {
      await tagRaw();
      await fixture.db.query(
        `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = $1`,
        [fixture.id.stgNet, fixture.prefix],
      );
      const asks: number[] = [];
      await service(
        authorizing([fixture.sales, fixture.eu, fixture.finance], (count) =>
          asks.push(count),
        ),
      ).traceLineage(who(["viewer"]), {
        node: fixture.id.stgNet,
        direction: "up",
        level: "column",
        depth: 1,
        expanded: false,
      });
      expect(asks).toEqual([1]);
    });
  });
});
