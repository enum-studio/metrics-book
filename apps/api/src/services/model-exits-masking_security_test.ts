import { randomUUID } from "node:crypto";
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
import { roleUrl } from "../../test/database.js";
import { catalogColumn } from "../../test/lineage-flags.js";
import {
  every,
  publishScope,
  recordTestRun,
  seedModelTests,
  TEST_ID_KEY,
  type ModelTestsSeed,
} from "../../test/model-tests-fixture.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { maskCell, maskingKey, tagPolicy } from "./masking.js";
import { createModelPreviews } from "./model-previews.js";
import { createModelProfiles } from "./model-profiles.js";
import { createModelTestsService } from "./model-tests.js";

// What a model's preview, profile and dbt test details show each caller, by
// the policy tags of the columns (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
// decision 5). Dataset access is pinned to the fixture's datasets and every
// `policy_tag` decision goes to a Cerbos of its own that serves the shipped
// policies, so `admin` unmasks every tag and `<tag>_reader` unmasks its tag.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = createAuditLog(auditPool, api);
const key = maskingKey("model-exits-masking test secret");
const principals: string[] = [];
const requests: string[] = [];

let policy: PolicyCerbos;
let tagAuthorizer: Authorizer;
let fixture: Fixture;
let seed: ModelTestsSeed;
let run: string;

beforeAll(() => {
  policy = startCerbosPolicy({});
  tagAuthorizer = createAuthorizer(policy.url);
});
afterAll(async () => {
  policy.close();
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[]) or request_id = any($2::uuid[])",
    [principals, requests],
  );
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  seed = await seedModelTests(fixture);
  flagged = [];
  await catalogColumn(fixture.db, "raw", "shop.customers.email", [
    fixture.sales,
    fixture.eu,
  ]);
});
afterEach(async () => {
  await fixture.remove();
});

const isTagAsk = (resources: readonly { kind: string }[]) =>
  resources.some((resource) => resource.kind === "policy_tag");

/** Datasets by name for the dataset decision; the real policy for tags. */
function authorizing(datasets: string[], tagsDown = false): Authorizer {
  return {
    hasAdminPermission: tagAuthorizer.hasAdminPermission,
    authorize(who, action, resources, options) {
      if (isTagAsk(resources)) {
        if (tagsDown) return Promise.reject(new Error("cerbos unreachable"));
        return tagAuthorizer.authorize(who, action, resources, options);
      }
      return Promise.resolve(
        resources.map((resource) => datasets.includes(resource.id)),
      );
    },
  };
}

const who = (roles: string[]) => {
  const principal = person(roles, "model-exits-masking-");
  principals.push(principal.id);
  return principal;
};
const requestId = () => {
  const id = randomUUID();
  requests.push(id);
  return id;
};
const viewer = () => who(["viewer"]);
const piiReader = () => who(["viewer", "pii_reader"]);
const admin = () => who(["admin"]);

/** One tag of the project, with the mask and aggregates the spec lists. */
async function declare(
  tag: string,
  mask: string,
  options: { step?: number } = {},
) {
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs)
     values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, $1 || ' tag',
       jsonb_build_object('name', $1::text, 'description', $1 || ' tag',
         'applies_when', 'At the source.', 'examples', '["x"]'::jsonb,
         'not_examples', '[]'::jsonb, 'owner', null, 'mask', $2::text,
         'aggregates', case when $2 = 'deny' then 'deny' else 'count_only' end)
         || case when $3::int is null then '{}'::jsonb
                 else jsonb_build_object('round_step', $3::int) end)`,
    [tag, mask, options.step ?? null],
  );
}

async function column(
  model: string,
  name: string,
  attrs: Record<string, unknown>,
) {
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', $2, $3::jsonb, $4)
     on conflict (id) do update set attrs = excluded.attrs`,
    [
      `dbt_column:${model}.${name}`,
      name,
      JSON.stringify(attrs),
      [fixture.sales, fixture.eu],
    ],
  );
}

/**
 * A dimension over the column that carries its own `policy:` tags, which the
 * column's YAML does not declare, as the catalog sync writes one.
 */
async function dimensionOver(
  model: string,
  name: string,
  attrs: Record<string, unknown>,
) {
  const id = `dimension:exits_${model}.${name}`;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dimension', 'semantic', $2, $3::jsonb, $4)`,
    [id, name, JSON.stringify(attrs), [fixture.sales, fixture.eu]],
  );
  await fixture.db.query(
    `insert into catalog_edge (child_id, parent_id, level, edge_type)
     values ($1, $2, 'column', 'reads')`,
    [id, `dbt_column:${model}.${name}`],
  );
}

const EMAIL = "alice@example.com";
const SALARY = "52340";

/**
 * The model's columns, each with the tags the case needs:
 *   email    pii (sha256)               text
 *   salary   salary (round, 1000)       integer
 *   vault    vault (deny)               text
 *   note     pii, and the mask is unfit text
 *   ghost    a tag no policy_tag node declares
 * and `id`, which carries none.
 */
async function tagColumns() {
  const model = seed.model;
  await declare("pii", "sha256");
  await declare("salary", "round", { step: 1000 });
  await declare("vault", "deny");
  await column(model, "id", { data_type: "integer" });
  await column(model, "email", {
    policy_tags: ["pii"],
    data_type: "text",
    profile_role: "category",
    profile_categories: ["alice.example"],
  });
  await column(model, "salary", {
    policy_tags: ["salary"],
    data_type: "integer",
    profile_role: "integer",
  });
  await column(model, "vault", { policy_tags: ["vault"], data_type: "text" });
  await column(model, "note", {
    policy_tags: ["pii"],
    policy_tags_unfit: ["pii"],
    data_type: "text",
  });
  await column(model, "ghost", { policy_tags: ["nogap"], data_type: "text" });
}

const COLUMNS = ["id", "email", "salary", "vault", "note", "ghost"];

/** What a column the lineage check refuses says to a reader who sees it all. */
const LINEAGE_FLAG = {
  code: "policy_tags.lineage_untagged",
  origin: "shop.customers.email",
  suggestion: "mb tags apply pii shop.customers.email --downstream",
};

/** How a preview or a profile lists the flagged id it leaves out. */
const WITHHELD_ID = {
  field: "id",
  tag: "pii",
  ...LINEAGE_FLAG,
};

/**
 * The flags the next published run's policy_tag_lineage step writes, by
 * column name of the seed model. Every exit reads them from that step's
 * table; the catalog's copy is for display.
 */
let flagged: string[] = [];

/** The flagged columns' lineage record, as the lineage step writes it. */
const flagsOf = (columns: readonly string[]) =>
  Object.fromEntries(
    columns.map((name) => [
      `dbt_column:${seed.model}.${name}`,
      { pii: { ...LINEAGE_FLAG, relations: [seed.model] } },
    ]),
  );

/** The served run's lineage step flags nothing, as after the tag is declared. */
async function clearFlags() {
  await fixture.db.query(
    "delete from policy_tag_lineage_flag where run_id = $1",
    [run],
  );
}

async function publish() {
  run = await recordTestRun(fixture, seed, {
    at: "2100-01-01T13:04:02.000Z",
    results: every(seed, "pass"),
    published: "2100-01-01T13:05:40.000Z",
    lineage: flagsOf(flagged),
  });
  await publishScope(fixture, seed, [fixture.sales, fixture.eu]);
  const sync = (
    await fixture.db.query<{ id: string }>(
      `update catalog_sync set started_at = '2100-01-01T00:00:00Z',
              finished_at = '2100-01-01T00:00:00Z'
        where git_sha = $1 returning id`,
      [fixture.gitSha],
    )
  ).rows[0]?.id;
  await fixture.db.query(
    `insert into catalog_model_preview
       (model_id, sync_id, publication_run_id, datasets, synthetic, relation, body)
     values ($1, $2, $3, $4, false, '{}', $5)`,
    [
      `dbt_model:${seed.model}`,
      sync,
      run,
      [fixture.sales, fixture.eu],
      {
        columns: COLUMNS,
        rows: [
          [1, EMAIL, Number(SALARY), "vault secret", "private note", "ghost"],
          [2, "bob@example.com", 71000, "vault two", "second note", "ghost 2"],
        ],
      },
    ],
  );
  return sync ?? "";
}

/**
 * The served run loses its lineage record, as a run published without the
 * policy_tag_lineage step would have none (General M2). Its flags and
 * column tags go with it.
 */
async function dropLineageRecord() {
  await fixture.db.query("delete from policy_tag_lineage where run_id = $1", [
    run,
  ]);
}

/**
 * The refusal of an exit whose served run has no lineage record: it names
 * the run in `field` and `value` (round 6 general L3).
 */
const catalogUnavailable = () => ({
  status: 503,
  code: "unavailable",
  field: "run_id",
  value: run,
});

const previews = (authorizer = authorizing([fixture.sales, fixture.eu])) =>
  createModelPreviews({
    pool: fixture.pool,
    audit,
    catalog: fixture.datasetCatalog,
    authorizer,
    gitSha: fixture.gitSha,
    allowAnonymous: false,
    maskingKey: key,
  });
const profiles = (authorizer = authorizing([fixture.sales, fixture.eu])) =>
  createModelProfiles({
    pool: fixture.pool,
    audit,
    catalog: fixture.datasetCatalog,
    authorizer,
    gitSha: fixture.gitSha,
    allowAnonymous: false,
  });
const tests = (authorizer = authorizing([fixture.sales, fixture.eu])) =>
  createModelTestsService({
    pool: fixture.pool,
    catalog: fixture.datasetCatalog,
    authorizer,
    audit,
    gitSha: fixture.gitSha,
    publicDemo: false,
    testIdKey: TEST_ID_KEY,
  });

const masking = async (request: string) =>
  (
    await migrator.query<{ after: unknown }>(
      "select after from audit_event where request_id = $1",
      [request],
    )
  ).rows.map((row) => row.after);
const hash = (value: string, type: "text" | "number" = "text") =>
  maskCell(value, tagPolicy("pii", null, { mask: "sha256" }), type, key);

describe("the column behind a withheld one", () => {
  it("is named only to a reader who sees it, in the preview, the profile and the tests", async () => {
    await tagColumns();
    flagged = ["id", "email"];
    await publish();
    // Read by finance alone: the model is visible, what it reads is not.
    await fixture.db.query(
      "update catalog_node set datasets = $1 where id = 'raw_column:raw_shop.customers.email'",
      [[fixture.finance]],
    );
    const answers = async (datasets: string[]) => {
      const allowed = authorizing(datasets);
      return {
        preview: await previews(allowed).get(admin(), seed.model, requestId()),
        profile: await profiles(allowed).get(admin(), seed.model, requestId()),
        tests: await tests(allowed)(admin(), seed.model, 10, requestId()),
      };
    };
    for (const [name, answer] of Object.entries(
      await answers([fixture.sales, fixture.eu]),
    )) {
      expect(answer.withheld_fields?.length, name).toBeGreaterThan(0);
      for (const each of answer.withheld_fields ?? [])
        expect(each, name).toMatchObject({
          tag: "pii",
          code: "policy_tags.lineage_untagged",
          origin: null,
        });
      expect(JSON.stringify(answer.withheld_fields), name).not.toContain(
        "customers",
      );
      // Elsewhere a model of that name is one every reader sees.
      expect(JSON.stringify(answer), name).not.toContain("shop.customers");
    }
    for (const [name, answer] of Object.entries(
      await answers([fixture.sales, fixture.eu, fixture.finance]),
    )) {
      expect(answer.withheld_fields?.length, name).toBeGreaterThan(0);
      for (const each of answer.withheld_fields ?? [])
        expect(each, name).toMatchObject(LINEAGE_FLAG);
    }
  });

  it("leaves a flagged column the reader may not see out of the tests answer", async () => {
    await tagColumns();
    // `cost` has a test and is finance's alone; `secret` is hidden.
    flagged = ["id", "cost", "secret"];
    await publish();
    const fields = async (datasets: string[]) =>
      (
        await tests(authorizing(datasets))(admin(), seed.model, 10, requestId())
      ).withheld_fields?.map(({ field }) => field);
    expect(await fields([fixture.sales, fixture.eu])).toEqual(["id"]);
    expect(
      (await fields([fixture.sales, fixture.eu, fixture.finance]))?.sort(),
    ).toEqual(["cost", "id"]);
  });
});

describe("model preview", () => {
  it("masks each tagged column for a reader without the tag and keeps denied ones out", async () => {
    await tagColumns();
    await publish();
    const request = requestId();
    const answer = await previews().get(viewer(), seed.model, request);

    // vault (deny), note (unfit mask) and ghost (no tag node) stay out.
    expect(answer.columns).toEqual(["id", "email", "salary"]);
    expect(answer.rows).toEqual([
      [1, hash(EMAIL), "52000"],
      [2, hash("bob@example.com"), "71000"],
    ]);
    expect(answer.masked_fields).toEqual([
      { field: "email", tag: "pii", mask: "sha256" },
      { field: "salary", tag: "salary", mask: "round" },
    ]);
    // Nothing of a masked or denied column leaves in any form.
    const text = JSON.stringify(answer);
    for (const secret of [
      EMAIL,
      "bob@example.com",
      SALARY,
      "71000,",
      "vault",
      "note",
      "ghost",
    ])
      expect(text).not.toContain(secret);
    // Every tag of a column not already withheld is decided once.
    expect(await masking(request)).toEqual([
      { unmasked: [], masked: ["nogap", "pii", "salary", "vault"] },
    ]);
  });

  it("shows the real values of a tag its reader may unmask", async () => {
    await tagColumns();
    await publish();
    const request = requestId();
    const answer = await previews().get(piiReader(), seed.model, request);

    // pii unmasks, so the unfit mask of note no longer matters.
    expect(answer.columns).toEqual(["id", "email", "salary", "note"]);
    expect(answer.rows[0]).toEqual([1, EMAIL, "52000", "private note"]);
    expect(answer.masked_fields).toEqual([
      { field: "salary", tag: "salary", mask: "round" },
    ]);
    expect(await masking(request)).toEqual([
      { unmasked: ["pii"], masked: ["nogap", "salary", "vault"] },
    ]);
  });

  it("follows a tag only the dimension over the column carries", async () => {
    await tagColumns();
    await column(seed.model, "email", { data_type: "text" });
    await column(seed.model, "vault", { data_type: "text" });
    await column(seed.model, "note", { data_type: "text" });
    await dimensionOver(seed.model, "email", { policy_tags: ["pii"] });
    await dimensionOver(seed.model, "vault", { policy_tags: ["vault"] });
    await dimensionOver(seed.model, "note", {
      policy_tags: ["pii"],
      policy_tags_unfit: ["pii"],
    });
    await dimensionOver(seed.model, "id", {});
    await publish();
    const answer = await previews().get(viewer(), seed.model, requestId());

    expect(answer.columns).toEqual(["id", "email", "salary"]);
    expect(answer.rows[0]).toEqual([1, hash(EMAIL), "52000"]);
    expect(answer.masked_fields).toEqual([
      { field: "email", tag: "pii", mask: "sha256" },
      { field: "salary", tag: "salary", mask: "round" },
    ]);
    expect(JSON.stringify(answer)).not.toContain(EMAIL);
    // Whoever may unmask the tag sees the column as before.
    const reader = await previews().get(piiReader(), seed.model, requestId());
    expect(reader.rows[0]).toEqual([1, EMAIL, "52000", "private note"]);
    const everything = await previews().get(admin(), seed.model, requestId());
    expect(everything.columns).toEqual(COLUMNS);
  });

  it("shows an admin every column in the clear", async () => {
    await tagColumns();
    await publish();
    const answer = await previews().get(admin(), seed.model, requestId());

    expect(answer.columns).toEqual(COLUMNS);
    expect(answer.rows[0]).toEqual([
      1,
      EMAIL,
      Number(SALARY),
      "vault secret",
      "private note",
      "ghost",
    ]);
    expect(answer.masked_fields).toBeUndefined();
  });

  it("withholds a column the lineage check flags from every reader, admins included", async () => {
    await tagColumns();
    // id derives from a pii column and declares no tag (mb check skipped).
    await column(seed.model, "id", { data_type: "integer" });
    flagged = ["id"];
    await publish();
    for (const reader of [viewer(), piiReader(), admin()]) {
      const answer = await previews().get(reader, seed.model, requestId());
      expect(answer.columns).not.toContain("id");
      expect(answer.rows.flat()).not.toContain(1);
      // Wave 4b general M4: the column is listed, never dropped silently.
      expect(answer.withheld_fields).toEqual([WITHHELD_ID]);
    }
    // Declaring the tag clears the flag: an admin sees the column again.
    await column(seed.model, "id", {
      policy_tags: ["pii"],
      data_type: "integer",
    });
    await clearFlags();
    const answer = await previews().get(admin(), seed.model, requestId());
    expect(answer.columns).toContain("id");
  });

  it("refuses with catalog_unavailable when the served run has no lineage record and the project declares a tag", async () => {
    await tagColumns();
    await publish();
    await dropLineageRecord();
    await expect(
      previews().get(admin(), seed.model, requestId()),
    ).rejects.toMatchObject(catalogUnavailable());
  });

  it("withholds a pii flag no pii tag stands for, even from an admin's decision", async () => {
    // A project that declares no pii tag keeps today's withholding.
    await column(seed.model, "email", { pii: true, data_type: "text" });
    await column(seed.model, "id", { data_type: "integer" });
    for (const name of ["salary", "vault", "note"])
      await column(seed.model, name, {});
    await publish();
    const answer = await previews().get(admin(), seed.model, requestId());

    // ghost has no catalog node, so it cannot be decided: withheld too.
    expect(answer.columns).toEqual(["id", "salary", "vault", "note"]);
  });

  it("keeps a pii flag withheld when only a dimension over it carries pii", async () => {
    await tagColumns();
    await column(seed.model, "email", { pii: true, data_type: "text" });
    await dimensionOver(seed.model, "email", { policy_tags: ["pii"] });
    await publish();
    const answer = await previews().get(piiReader(), seed.model, requestId());

    expect(answer.columns).not.toContain("email");
    expect(JSON.stringify(answer)).not.toContain(EMAIL);
  });

  it("refuses the request when Cerbos cannot decide a tag, showing nothing", async () => {
    await tagColumns();
    await publish();
    await expect(
      previews(authorizing([fixture.sales, fixture.eu], true)).get(
        viewer(),
        seed.model,
        requestId(),
      ),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("returns nothing when every column is withheld", async () => {
    await tagColumns();
    await fixture.db.query(
      "update catalog_node set attrs = attrs || '{\"hidden\":true}' where id = any($1::text[])",
      [COLUMNS.slice(1).map((name) => `dbt_column:${seed.model}.${name}`)],
    );
    await column(seed.model, "id", { policy_tags: ["vault"] });
    await publish();
    await expect(
      previews().get(viewer(), seed.model, requestId()),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("model profile", () => {
  const stats = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    null_count: 0,
    non_null_count: 20,
    distinct_count: 2,
    ...extra,
  });
  async function profile(sync: string) {
    const category = {
      classification: { role: "category", reason: "declared_role", version: 2 },
      category_frequencies: {
        buckets: [{ label: "alice.example", count: 12 }],
        other_count: 8,
      },
    };
    const numeric = {
      classification: { role: "integer", reason: "declared_role", version: 2 },
      numeric_distribution: {
        min: SALARY,
        p25: "55000",
        median: "60000",
        p75: "65000",
        max: "71000",
        buckets: [{ upper: "71000", count: 20 }],
      },
    };
    await fixture.db.query(
      `insert into catalog_model_profile_history
         (model_id, publication_run_id, synthetic, datasets, columns, body)
       values ($1, $2, false, $3, $4, $5)`,
      [
        `dbt_model:${seed.model}`,
        run,
        [fixture.sales, fixture.eu],
        COLUMNS,
        {
          row_count: 20,
          sampled: false,
          sample_limit: 10_000,
          columns: COLUMNS.map((name) =>
            stats(
              name,
              name === "email" ? category : name === "salary" ? numeric : {},
            ),
          ),
        },
      ],
    );
    return sync;
  }

  it("shows only counts for every column not in the clear for the reader", async () => {
    await tagColumns();
    await profile(await publish());
    const request = requestId();
    const answer = await profiles().get(viewer(), seed.model, request);

    // Denied (vault), unfit (note) and undeclared (ghost) columns are left
    // out; masked ones show counts alone: no classification, metric, top
    // value, distribution, minimum or maximum.
    expect(answer.profile?.columns.map((entry) => entry.name)).toEqual([
      "id",
      "email",
      "salary",
    ]);
    expect(answer.profile?.columns.slice(1)).toEqual(
      ["email", "salary"].map((name) => ({
        name,
        null_count: 0,
        non_null_count: 20,
        distinct_count: 2,
        statistics_suppressed: true,
      })),
    );
    expect(answer.masked_fields).toEqual([
      { field: "email", tag: "pii", mask: "sha256" },
      { field: "salary", tag: "salary", mask: "round" },
    ]);
    const text = JSON.stringify(answer);
    for (const secret of ["alice.example", SALARY, "71000", "55000", "p25"])
      expect(text).not.toContain(secret);
    expect(await masking(request)).toEqual([
      { unmasked: [], masked: ["nogap", "pii", "salary", "vault"] },
    ]);
  });

  it("follows a tag only the dimension over the column carries", async () => {
    await tagColumns();
    await column(seed.model, "email", {
      data_type: "text",
      profile_role: "category",
      profile_categories: ["alice.example"],
    });
    await dimensionOver(seed.model, "email", { policy_tags: ["pii"] });
    await profile(await publish());
    const email = async (reader: ReturnType<typeof who>) =>
      (
        await profiles().get(reader, seed.model, requestId())
      ).profile?.columns.find((entry) => entry.name === "email");

    expect(await email(viewer())).toEqual({
      name: "email",
      null_count: 0,
      non_null_count: 20,
      distinct_count: 2,
      statistics_suppressed: true,
    });
    expect((await email(piiReader()))?.category_frequencies?.buckets).toEqual([
      { label: "alice.example", count: 12 },
    ]);
  });

  it("shows full statistics for a column whose every tag the reader may unmask", async () => {
    await tagColumns();
    await profile(await publish());
    const request = requestId();
    const answer = await profiles().get(piiReader(), seed.model, request);
    const columns = new Map(
      answer.profile?.columns.map((entry) => [entry.name, entry]),
    );

    expect(columns.get("email")?.category_frequencies?.buckets).toEqual([
      { label: "alice.example", count: 12 },
    ]);
    // salary stays masked for a pii reader.
    expect(columns.get("salary")).not.toHaveProperty("numeric_distribution");
    expect(columns.get("salary")?.statistics_suppressed).toBe(true);
    expect(columns.has("vault")).toBe(false);
    expect(answer.masked_fields).toEqual([
      { field: "salary", tag: "salary", mask: "round" },
    ]);
    expect(await masking(request)).toEqual([
      { unmasked: ["pii"], masked: ["nogap", "salary", "vault"] },
    ]);

    const everything = await profiles().get(admin(), seed.model, requestId());
    expect(
      everything.profile?.columns.find((entry) => entry.name === "salary")
        ?.numeric_distribution?.min,
    ).toBe(SALARY);
    expect(everything.profile?.columns).toHaveLength(COLUMNS.length);
    expect(everything.masked_fields).toBeUndefined();
  });

  it("leaves out a flagged pii column when the project declares no pii tag", async () => {
    await column(seed.model, "email", { pii: true, data_type: "text" });
    await column(seed.model, "id", { data_type: "integer" });
    await profile(await publish());
    const answer = await profiles().get(admin(), seed.model, requestId());

    // A stale stored profile still holds email's counts; none leave.
    expect(answer.profile?.columns.map((entry) => entry.name)).toEqual(["id"]);
    expect(JSON.stringify(answer)).not.toContain('"email"');
  });

  it("leaves out a column the lineage check flags, even for an admin", async () => {
    await tagColumns();
    await column(seed.model, "id", { data_type: "integer" });
    flagged = ["id"];
    await profile(await publish());
    const answer = await profiles().get(admin(), seed.model, requestId());

    expect(answer.profile?.columns.map((entry) => entry.name)).not.toContain(
      "id",
    );
    expect(answer.profile?.columns.map((entry) => entry.name)).toContain(
      "email",
    );
    expect(answer.withheld_fields).toEqual([WITHHELD_ID]);
  });

  it("refuses with catalog_unavailable when the served run has no lineage record and the project declares a tag", async () => {
    await tagColumns();
    await profile(await publish());
    await dropLineageRecord();
    await expect(
      profiles().get(admin(), seed.model, requestId()),
    ).rejects.toMatchObject(catalogUnavailable());
  });

  it("stores no masked value: another reader of the same run sees the real statistics", async () => {
    await tagColumns();
    await profile(await publish());
    await profiles().get(viewer(), seed.model, requestId());
    const stored = await fixture.db.query<{ body: string }>(
      "select body::text as body from catalog_model_profile_history where model_id = $1",
      [`dbt_model:${seed.model}`],
    );
    expect(stored.rows[0]?.body).toContain(SALARY);
  });
});

describe("dbt test details", () => {
  async function results() {
    await publish();
    await recordTestRun(fixture, seed, {
      at: "2100-01-01T14:03:11.000Z",
      results: [
        ...every(seed, "pass").filter(([id]) => id !== seed.test.email),
        [seed.test.email, "fail", 3, "Got 3 results"],
      ],
    });
  }
  const emailTest = async (
    reader: ReturnType<typeof who>,
    request = requestId(),
  ) => {
    const answer = await tests()(reader, seed.model, 10, request);
    const found = answer.tests.find((entry) => entry.column === "email");
    return { answer, found, request };
  };

  it("shows a tagged column's test as status only to a reader without the tag", async () => {
    await declare("pii", "sha256");
    await column(seed.model, "email", { policy_tags: ["pii"] });
    await results();
    const { answer, found, request } = await emailTest(viewer());

    expect(answer.details).toBe("full");
    expect(found).toMatchObject({
      latest: { status: "fail", failures: null, message: null },
      arguments: null,
    });
    expect(found?.id).not.toBe(seed.test.email);
    expect(JSON.stringify(answer)).not.toContain("Got 3 results");
    // The other columns' tests keep their details.
    expect(
      answer.tests.find((entry) => entry.column === "id")?.latest?.status,
    ).toBe("pass");
    expect(await masking(request)).toEqual([{ unmasked: [], masked: ["pii"] }]);
  });

  it("follows a tag only the dimension over the column carries", async () => {
    await declare("pii", "sha256");
    await column(seed.model, "email", {});
    await dimensionOver(seed.model, "email", { policy_tags: ["pii"] });
    await results();
    const { answer, found } = await emailTest(viewer());

    expect(found).toMatchObject({
      latest: { status: "fail", failures: null, message: null },
      arguments: null,
    });
    expect(JSON.stringify(answer)).not.toContain("Got 3 results");
    expect((await emailTest(piiReader())).found?.latest?.failures).toBe(3);
  });

  it("shows the details to a reader who may unmask every tag on the column", async () => {
    await declare("pii", "sha256");
    await column(seed.model, "email", { policy_tags: ["pii"] });
    await results();
    for (const reader of [piiReader(), admin()]) {
      const { found } = await emailTest(reader);
      expect(found).toMatchObject({
        id: seed.test.email,
        latest: { status: "fail", failures: 3, message: "Got 3 results" },
      });
    }
    const { request } = await emailTest(piiReader());
    expect(await masking(request)).toEqual([{ unmasked: ["pii"], masked: [] }]);
  });

  it("needs every tag of a column, and a deny or unfit tag hides the details from a pii reader", async () => {
    await declare("pii", "sha256");
    await declare("vault", "deny");
    await column(seed.model, "email", { policy_tags: ["pii", "vault"] });
    await results();
    const { found, request } = await emailTest(piiReader());

    expect(found).toMatchObject({
      latest: { failures: null, message: null },
      arguments: null,
    });
    expect(await masking(request)).toEqual([
      { unmasked: ["pii"], masked: ["vault"] },
    ]);
    // A tag whose mask does not fit, and one no node declares, mask like the rest.
    await column(seed.model, "email", {
      policy_tags: ["pii", "nogap"],
      policy_tags_unfit: ["pii"],
    });
    expect((await emailTest(viewer())).found?.latest?.failures).toBeNull();
    expect((await emailTest(piiReader())).found?.latest?.failures).toBeNull();
    expect((await emailTest(admin())).found?.latest?.failures).toBe(3);
  });

  it("keeps a column the lineage check flags at status for everyone, admins included", async () => {
    // A project that skipped mb check: email derives from a pii column and
    // declares no tag, so the catalog sync flags it.
    await declare("pii", "sha256");
    flagged = ["email"];
    await results();
    for (const reader of [viewer(), piiReader(), admin()]) {
      const { answer, found } = await emailTest(reader);
      expect(found?.latest).toMatchObject({ failures: null, message: null });
      expect(JSON.stringify(answer)).not.toContain("Got 3 results");
      // Decision 3: the test details list the flagged column they hold back.
      expect(answer.withheld_fields).toEqual([
        { ...WITHHELD_ID, field: "email" },
      ]);
    }
    // Declaring the tag clears the flag: an admin sees the details again.
    await column(seed.model, "email", { policy_tags: ["pii"] });
    await clearFlags();
    const cleared = await emailTest(admin());
    expect(cleared.found?.latest?.failures).toBe(3);
    expect(cleared.answer.withheld_fields).toBeUndefined();
  });

  it("refuses with catalog_unavailable when the served run has no lineage record and the project declares a tag", async () => {
    await declare("pii", "sha256");
    await column(seed.model, "email", { policy_tags: ["pii"] });
    await results();
    await dropLineageRecord();
    await expect(
      tests()(admin(), seed.model, 10, requestId()),
    ).rejects.toMatchObject(catalogUnavailable());
  });

  it("keeps a flagged pii column at status when the project declares no pii tag", async () => {
    await column(seed.model, "email", { pii: true });
    await results();
    const { found } = await emailTest(admin());

    expect(found?.latest?.failures).toBeNull();
  });

  it("refuses the request when Cerbos cannot decide a tag", async () => {
    await declare("pii", "sha256");
    await column(seed.model, "email", { policy_tags: ["pii"] });
    await results();
    await expect(
      tests(authorizing([fixture.sales, fixture.eu], true))(
        viewer(),
        seed.model,
        10,
        requestId(),
      ),
    ).rejects.toMatchObject({ status: 503 });
  });
});
