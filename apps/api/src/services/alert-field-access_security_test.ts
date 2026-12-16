import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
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
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import {
  checkAlertFields,
  maskedAlertFields,
  type AlertFieldDeps,
} from "./alert-field-access.js";
import { alertWithholding } from "./team-alert-visibility.js";
import { ServiceError } from "./service-error.js";

// Who may filter or break an alert down by a field, and who sees a team rule
// that does, on real Postgres and the shipped Cerbos policies. "Masked" is the
// tags dimensionTags reads (query-masking.ts), the one definition a query and a
// page's figures use: a field tagged for a tag the reader may not unmask, or a
// field the catalog does not list in a model with such a tag, is masked.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
let policy: PolicyCerbos;
let tagAuthorizer: Authorizer;
let fixture: Fixture;

beforeAll(() => {
  policy = startCerbosPolicy({});
  tagAuthorizer = createAuthorizer(policy.url);
});
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  await tagCustomerKey();
});
afterEach(async () => {
  await fixture.remove();
});
afterAll(async () => {
  policy.close();
  await migrator.end();
});

/**
 * Datasets by name for describe and query, each its own list; the shipped
 * policy for every policy tag.
 */
function authorizing(
  describe: readonly string[],
  query: readonly string[] = describe,
): Authorizer {
  return {
    hasAdminPermission: tagAuthorizer.hasAdminPermission,
    authorize(who, action, resources, options) {
      if (resources.some((resource) => resource.kind === "policy_tag"))
        return tagAuthorizer.authorize(who, action, resources, options);
      const allowed = action === "query" ? query : describe;
      return Promise.resolve(
        resources.map((resource) => allowed.includes(resource.id)),
      );
    },
  };
}
const deps = (authorizer: Authorizer): AlertFieldDeps => ({
  // Reads go through the fixture's session, which holds the seed.
  pool: Object.assign(Object.create(null) as object, {
    connect: () => fixture.pool.connect(),
    query: (text: string, values?: unknown[]) => fixture.db.query(text, values),
  }) as AlertFieldDeps["pool"],
  authorizer,
});
const field = (id: string) => id.slice("dimension:".length);
const viewer = () => person(["viewer"], "alert-fields-");
const reader = () => person([`${fixture.prefix}_reader`], "alert-fields-");

/** Tags the sales model's customer key with a sha256 tag `viewer` may not unmask. */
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
    `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = $1`,
    [fixture.id.customerKey, tag],
  );
}

it("refuses a field the metric cannot be broken down by with its field and a suggestion", async () => {
  const CUSTOMER = field(fixture.id.customerKey);
  const CHANNEL = field(fixture.id.channel);
  const refusal = await checkAlertFields(
    deps(authorizing([fixture.sales])),
    viewer(),
    { split_by: [CUSTOMER] },
    [],
    CHANNEL,
  ).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(ServiceError);
  expect(refusal).toMatchObject({
    status: 400,
    code: "invalid_body",
    field: "by",
    value: CHANNEL,
    suggestion: `Use one of ${CUSTOMER}.`,
  });
  // A field no model lists, in a model with no tag: unknown, not masked.
  const nope = `${fixture.prefix}_eu_m.nope`;
  await expect(
    checkAlertFields(
      deps(authorizing([fixture.sales])),
      viewer(),
      { split_by: [CHANNEL] },
      [{ field: nope, values: ["x"] }],
      null,
    ),
  ).rejects.toMatchObject({ status: 400, field: "filters", value: nope });
});

it("hides the metric when a filter or breakdown field is masked for the writer", async () => {
  const CUSTOMER = field(fixture.id.customerKey);
  const CHANNEL = field(fixture.id.channel);
  const metric = { split_by: [CUSTOMER, CHANNEL] };
  const cases: [{ field: string; values: string[] }[], string | null][] = [
    [[{ field: CUSTOMER, values: ["c_1"] }], null],
    [[], CUSTOMER],
    // A masked field beside an unmasked one is still masked.
    [
      [
        { field: CHANNEL, values: ["web"] },
        { field: CUSTOMER, values: ["c_1"] },
      ],
      null,
    ],
  ];
  for (const [filters, by] of cases)
    await expect(
      checkAlertFields(
        deps(authorizing([fixture.sales])),
        viewer(),
        metric,
        filters,
        by,
      ),
    ).rejects.toMatchObject({ status: 404, code: "metric_not_found" });
  await expect(
    checkAlertFields(
      deps(authorizing([fixture.sales])),
      reader(),
      metric,
      [{ field: CUSTOMER, values: ["c_1"] }],
      CHANNEL,
    ),
  ).resolves.toBeUndefined();
});

it("counts a field missing from the catalog as masked when its model holds a masked tag, unknown otherwise", async () => {
  const gone = `${fixture.prefix}_sales_m.gone`;
  const elsewhere = `${fixture.prefix}_eu_m.gone`;
  const CHANNEL = field(fixture.id.channel);
  const masked = await maskedAlertFields(
    deps(authorizing([fixture.sales])),
    viewer(),
    [gone, CHANNEL, elsewhere],
  );
  expect([...masked]).toEqual([gone]);
  expect(
    (
      await maskedAlertFields(deps(authorizing([fixture.sales])), reader(), [
        gone,
        CHANNEL,
      ])
    ).size,
  ).toBe(0);
  // The writer is told the metric is not found, as for any masked field.
  await expect(
    checkAlertFields(
      deps(authorizing([fixture.sales])),
      viewer(),
      { split_by: [CHANNEL] },
      [{ field: gone, values: ["x"] }],
      null,
    ),
  ).rejects.toMatchObject({ status: 404, code: "metric_not_found" });
});

it("refuses a value its field's catalog type cannot take, naming field, value, rule and a suggestion", async () => {
  const CHANNEL = field(fixture.id.channel);
  await fixture.db.query(
    `update catalog_node set attrs = attrs || '{"type":"number"}'::jsonb where id = $1`,
    [fixture.id.channel],
  );
  const refusal = await checkAlertFields(
    deps(authorizing([fixture.sales])),
    viewer(),
    { split_by: [CHANNEL] },
    [{ field: CHANNEL, values: ["web"] }],
    null,
  ).catch((error: unknown) => error);
  expect(refusal).toMatchObject({
    status: 400,
    code: "invalid_body",
    field: "filters",
    value: "web",
    rule: `${CHANNEL} is of type number`,
  });
  expect((refusal as ServiceError).suggestion).toMatch(/number/u);
  await expect(
    checkAlertFields(
      deps(authorizing([fixture.sales])),
      viewer(),
      { split_by: [CHANNEL] },
      [{ field: CHANNEL, values: [3, "4.5"] }],
      null,
    ),
  ).resolves.toBeUndefined();
});

it("withholds a team rule with a masked filter, or any filter or breakdown from one who may not query, and nothing else", async () => {
  const CUSTOMER = field(fixture.id.customerKey);
  const CHANNEL = field(fixture.id.channel);
  const metric = `${fixture.sales}.net_sales`;
  const plain = { metric, filters: [], by: null };
  const maskedFilter = {
    metric,
    filters: [{ field: CUSTOMER, values: ["c_1"] }],
    by: null,
  };
  const channelFilter = {
    metric,
    filters: [{ field: CHANNEL, values: ["web"] }],
    by: null,
  };
  const brokenDown = { metric, filters: [], by: CHANNEL };
  const rules = [plain, maskedFilter, channelFilter, brokenDown];
  const seen = async (
    who: ReturnType<typeof viewer>,
    authorizer: Authorizer,
  ) => {
    const hidden = await alertWithholding(
      { ...deps(authorizer), datasets: fixture.datasetCatalog },
      who,
      rules,
    );
    return rules.map(hidden);
  };
  // Describe and query, masked: only the masked filter is withheld.
  expect(await seen(viewer(), authorizing([fixture.sales]))).toEqual([
    false,
    true,
    false,
    false,
  ]);
  // Unmasked: nothing is.
  expect(await seen(reader(), authorizing([fixture.sales]))).toEqual([
    false,
    false,
    false,
    false,
  ]);
  // Describe but not query: every rule about the dataset's rows is.
  expect(await seen(reader(), authorizing([fixture.sales], []))).toEqual([
    false,
    true,
    true,
    true,
  ]);
  // Not even describe: all of them.
  expect(await seen(reader(), authorizing([]))).toEqual([
    true,
    true,
    true,
    true,
  ]);
});
