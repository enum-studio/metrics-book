import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  CatalogRecordType,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  addRecordWriter,
  budgetType,
  RECORD_ACTIONS,
  RECORD_TYPES,
  type RecordWriter,
} from "../../test/records.js";
import { deployRecordTypes } from "../db/migrate.js";
import { ServiceError } from "./query.js";
import { createMetricBudget } from "./metric-owners.js";
import {
  createRecordStore,
  recordWriteInput,
  type RecordCatalog,
} from "./record-store.js";

// Budget owners come from a metric tag, not from a role per record type. A
// role <team>_budget_owner writes the budget of every metric tagged
// budget:<team>; admin writes every budget; the type's action roles write
// none. The api sends the metric's catalog tags to the shipped Cerbos policy,
// and the write's audit row keeps what the decision rested on.

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const SALES = `owned_sales_${suffix}`;
const SPEND = `owned_spend_${suffix}`;
const UNTAGGED = `owned_orders_${suffix}`;
const TAGS: Record<string, string[]> = {
  [SALES]: ["budget:finance", "owner:commercial", "rollup:sum"],
  [SPEND]: ["budget:marketing", "label:finance", "rollup:sum"],
  [UNTAGGED]: ["owner:finance", "rollup:sum"],
};
// Metrics whose catalog node is not where the runner writes the declared one.
const BARE = `owned_bare_${suffix}`;
const BORROWED = `owned_borrowed_${suffix}`;
const TWICE = `owned_twice_${suffix}`;
const BUDGET = budgetType([
  ...[SALES, SPEND, UNTAGGED, BARE, BORROWED, TWICE].map((metric) => ({
    metric,
    dataset: "orders",
  })),
  { metric: TWICE, dataset: "marketing" },
]);
/** Catalog metric nodes as the runner writes them: metric:<dataset>.<metric>. */
const NODES: { id: string; name: string; dataset: string; tags: string[] }[] = [
  ...Object.entries(TAGS).map(([name, tags]) => ({
    id: `metric:orders.${name}`,
    name,
    dataset: "orders",
    tags,
  })),
  // A node keyed by the bare name is not the declared metric's node.
  {
    id: `metric:${BARE}`,
    name: BARE,
    dataset: "orders",
    tags: ["budget:finance"],
  },
  // The same short name in another dataset is another metric.
  {
    id: `metric:marketing.${BORROWED}`,
    name: BORROWED,
    dataset: "marketing",
    tags: ["budget:finance"],
  },
  // Declared in two datasets: the record's bare name names neither, though
  // the catalog holds one node for the name.
  {
    id: `metric:orders.${TWICE}`,
    name: TWICE,
    dataset: "orders",
    tags: ["budget:finance"],
  },
];
BUDGET.split_by = { [SALES]: ["country"], [SPEND]: ["channel"] };
// The action that writes budgets names broad roles: the record type's own
// rule, not the action's, decides whose budget a person sets.
const SET_BUDGET: CatalogAction = {
  name: "set_budget",
  label: "Set budget",
  entity: "orders.order",
  fields: [],
  target: { records: BUDGET.name },
  roles: ["admin", "viewer", "account_manager"],
};
const SCALE =
  BUDGET.fields.find((field) => field.name === "value")?.scale ?? Number.NaN;
const real = createAuthorizer(cerbosUrl());
// These cases are about who owns a budget. Whose metric is withheld is
// target-access_security_test.ts's.
const visible = () => Promise.resolve({ refusal: null });
const CATALOG = {
  actions: [...RECORD_ACTIONS, SET_BUDGET],
  record_types: [...RECORD_TYPES, BUDGET],
};
const store = createRecordStore(api, real, CATALOG);

let year = new Date().getUTCFullYear() + 3;
const month = (metric: string) => {
  year += 1;
  return {
    attach_metric: metric,
    attach_grain: "month",
    attach_from: `${String(year)}-01-01`,
    attach_to: `${String(year)}-01-31`,
  };
};

let writers: RecordWriter[];
const as = (index: number, roles: string[], extra: Partial<Principal> = {}) => {
  const writer = writers[index];
  if (writer === undefined) throw new Error("missing writer");
  return {
    kind: "person",
    id: writer.id,
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: writer.session },
    ...extra,
  } satisfies Principal;
};

beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), [...RECORD_TYPES, BUDGET]);
  writers = await Promise.all([0, 1, 2, 3].map(() => addRecordWriter(owner)));
  for (const node of NODES)
    await owner.query(
      `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
        values ($1,'metric','semantic',$2,$3,array[$3],jsonb_build_object('tags',$4::jsonb))`,
      [node.id, node.name, node.dataset, JSON.stringify(node.tags)],
    );
});
afterAll(async () => {
  await owner.query("delete from catalog_node where id=any($1::text[])", [
    NODES.map((node) => node.id),
  ]);
  await Promise.all([owner.end(), api.end()]);
});

async function refused(work: Promise<unknown>): Promise<ServiceError> {
  const error: unknown = await work.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ServiceError))
    throw new Error("expected a ServiceError", { cause: error });
  return error;
}

async function audit(request: string) {
  const { rows } = await owner.query<{
    decision: string;
    resource_kind: string;
    after: { authorization?: unknown };
  }>(
    "select decision, resource_kind, after from audit_event where request_id=$1",
    [request],
  );
  return rows;
}

const finance = () => as(0, ["viewer", "finance_budget_owner"]);

describe("a team's budget owner", () => {
  it("writes the budget of a budget:finance metric, and the audit row keeps the tags and the matched role", async () => {
    const request = randomUUID();
    const written = await store.createRecord(
      finance(),
      request,
      BUDGET.name,
      month(SALES),
      { value: "120000.25" },
    );
    expect(written.version).toBe(1);
    expect(await audit(request)).toEqual([
      {
        decision: "allow",
        resource_kind: "record",
        after: expect.objectContaining({
          authorization: {
            owners_from: ["budget"],
            metric: SALES,
            metric_tags: ["budget:finance", "owner:commercial", "rollup:sum"],
            matched_roles: ["finance_budget_owner"],
          },
        }) as unknown,
      },
    ]);
    await expect(
      store.addVersion(finance(), randomUUID(), BUDGET.name, written.id, {
        value: "118000",
      }),
    ).resolves.toEqual({ id: written.id, version: 2 });
  });

  it("is refused on a budget:marketing metric, and on an untagged one, with the decision inputs audited", async () => {
    for (const metric of [SPEND, UNTAGGED]) {
      const request = randomUUID();
      const error = await refused(
        store.createRecord(finance(), request, BUDGET.name, month(metric), {
          value: "1",
        }),
      );
      expect([error.status, error.code]).toEqual([403, "forbidden"]);
      const [row] = await audit(request);
      expect(row?.decision).toBe("deny");
      expect(row?.after.authorization).toEqual({
        owners_from: ["budget"],
        metric,
        metric_tags: TAGS[metric]?.filter((tag) => !tag.startsWith("label:")),
        matched_roles: [],
      });
    }
  });

  it("is refused an edit or a hide of another team's budget, decided on the stored record's metric", async () => {
    const theirs = await store.createRecord(
      as(1, ["marketing_budget_owner"]),
      randomUUID(),
      BUDGET.name,
      month(SPEND),
      { value: "5000" },
    );
    for (const work of [
      store.addVersion(finance(), randomUUID(), BUDGET.name, theirs.id, {
        value: "1",
      }),
      store.hideRecord(finance(), randomUUID(), BUDGET.name, theirs.id),
    ])
      expect((await refused(work)).code).toBe("forbidden");
  });
});

describe("the metric's tags", () => {
  it("come only from the declared dataset's node, never a bare id, another dataset or an ambiguous name", async () => {
    for (const metric of [BARE, BORROWED, TWICE]) {
      const request = randomUUID();
      const error = await refused(
        store.createRecord(finance(), request, BUDGET.name, month(metric), {
          value: "1",
        }),
      );
      expect([error.status, error.code]).toEqual([403, "forbidden"]);
      const [row] = await audit(request);
      expect(row?.decision).toBe("deny");
      expect(row?.after.authorization).toEqual({
        owners_from: ["budget"],
        metric,
        metric_tags: [],
        matched_roles: [],
      });
    }
  });
});

describe("an allow that names no owner role", () => {
  // A project whose policies predate owner writes: its writers rule does not
  // exclude edit: owner, so the real Cerbos allows the action's roles through
  // it, and no rule outputs the roles the allow rested on.
  const decide = real.decide;
  if (decide === undefined) throw new Error("the Cerbos authorizer decides");
  const older: Authorizer = {
    ...real,
    decide: (principal, action, resource) =>
      decide(principal, action, {
        ...resource,
        attr: { ...resource.attr, edit: "role" },
      }),
  };
  const olderStore = createRecordStore(api, older, CATALOG);

  it("is refused and audited as a deny, though Cerbos allowed it", async () => {
    const request = randomUUID();
    const error = await refused(
      olderStore.createRecord(
        as(2, ["viewer"]),
        request,
        BUDGET.name,
        month(SALES),
        { value: "1" },
      ),
    );
    expect([error.status, error.code]).toEqual([403, "forbidden"]);
    expect(await audit(request)).toEqual([
      {
        decision: "deny",
        resource_kind: "record_type",
        after: expect.objectContaining({
          authorization: {
            owners_from: ["budget"],
            metric: SALES,
            metric_tags: ["budget:finance", "owner:commercial", "rollup:sum"],
            matched_roles: [],
            allowed_without_owner_role: true,
          },
        }) as unknown,
      },
    ]);
  });

  it("is refused when the authorizer cannot name the basis at all", async () => {
    const silent: Authorizer = {
      authorize: (...args) => real.authorize(...args),
      hasAdminPermission: real.hasAdminPermission,
    };
    const error = await refused(
      createRecordStore(api, silent, CATALOG).createRecord(
        as(3, ["admin"]),
        randomUUID(),
        BUDGET.name,
        month(SALES),
        { value: "1" },
      ),
    );
    expect(error.code).toBe("forbidden");
  });
});

describe("everyone else", () => {
  it("refuses viewer and the action's own roles, which name no team", async () => {
    for (const roles of [["viewer"], ["account_manager"], ["_budget_owner"]])
      expect(
        (
          await refused(
            store.createRecord(
              as(2, roles),
              randomUUID(),
              BUDGET.name,
              month(SALES),
              { value: "1" },
            ),
          )
        ).code,
      ).toBe("forbidden");
  });

  it("refuses an anonymous visitor", async () => {
    const error = await refused(
      store.createRecord(
        {
          kind: "anonymous",
          id: "anonymous",
          roles: ["viewer"],
          attributes: {},
          via: "browser",
          client_id: null,
        },
        randomUUID(),
        BUDGET.name,
        month(SALES),
        { value: "1" },
      ),
    );
    expect([error.status, error.code]).toEqual([403, "forbidden"]);
  });

  it("refuses an admin while impersonating, and lets admin write every budget otherwise", async () => {
    const impersonating = as(3, ["admin"], {
      impersonation: {
        id: randomUUID(),
        actor_person_id: writers[0]?.id ?? "",
        actor_session_id: writers[0]?.session ?? "",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const error = await refused(
      store.createRecord(
        impersonating,
        randomUUID(),
        BUDGET.name,
        month(SALES),
        {
          value: "1",
        },
      ),
    );
    expect(error.code).toBe("access.impersonation_read_only");
    const request = randomUUID();
    await store.createRecord(
      as(3, ["admin"]),
      request,
      BUDGET.name,
      month(UNTAGGED),
      {
        value: "7",
      },
    );
    const [row] = await audit(request);
    expect(row?.after.authorization).toMatchObject({
      matched_roles: ["admin"],
    });
  });
});

it("finance owns every split value of its metric; marketing owns none, with narrow audited", async () => {
  const target = { ...month(SALES), narrow: { country: "DK" } };
  const request = randomUUID();
  const written = await store.createRecord(
    finance(),
    request,
    BUDGET.name,
    target,
    {
      value: "1500.25",
    },
  );
  const [allowed] = await audit(request);
  expect(allowed?.decision).toBe("allow");
  expect(allowed?.after).toMatchObject({ narrow: { country: "DK" } });
  const denied = randomUUID();
  const deniedTarget = { ...month(SALES), narrow: { country: "SE" } };
  const error = await refused(
    store.createRecord(
      as(1, ["marketing_budget_owner"]),
      denied,
      BUDGET.name,
      deniedTarget,
      { value: "1" },
    ),
  );
  expect([error.status, error.code]).toEqual([403, "forbidden"]);
  const [row] = await audit(denied);
  expect(row?.decision).toBe("deny");
  expect(row?.after).toMatchObject(deniedTarget);
  for (const operation of ["edit", "hide"]) {
    const refusedRequest = randomUUID();
    const marketing = as(1, ["marketing_budget_owner"]);
    const work =
      operation === "edit"
        ? store.addVersion(marketing, refusedRequest, BUDGET.name, written.id, {
            value: "1",
          })
        : store.hideRecord(marketing, refusedRequest, BUDGET.name, written.id);
    expect((await refused(work)).code).toBe("forbidden");
    const [denial] = await audit(refusedRequest);
    expect(denial?.after).toMatchObject(target);
  }
});

it("names the record holding the spelling, never the spelling, for a case alias", async () => {
  // Aliases share a namespace across all live periods, including other tests.
  const spelling = `DK_${randomUUID()}`;
  const target = { ...month(SALES), narrow: { country: spelling } };
  const written = await store.createRecord(
    finance(),
    randomUUID(),
    BUDGET.name,
    target,
    { value: "10" },
  );
  const error = await refused(
    store.createRecord(
      finance(),
      randomUUID(),
      BUDGET.name,
      { ...target, narrow: { country: spelling.toLowerCase() } },
      { value: "20" },
    ),
  );
  expect(error).toMatchObject({
    status: 409,
    code: "records.split_value_case",
    field: "narrow",
    value: written.id,
    suggestion: `Send the country value exactly as record ${written.id} spells it: read that record, then copy its narrow.country.`,
  });
});

describe("the budget block of a metric's owners answer", () => {
  // The web shows the Budget tab and unlocks cells from this block, so it must
  // agree with the write rule it previews: the same Cerbos input. The owners
  // route keys a metric as the runner does, <dataset>.<metric>.
  const budget = createMetricBudget(real, CATALOG, visible);
  const key = (metric: string) => `orders.${metric}`;

  it("lets a finance budget owner set SALES and not SPEND, and lists the type's grains and splits", async () => {
    expect(await budget(api, finance(), key(SALES))).toEqual({
      record_type: BUDGET.name,
      grains: ["month", "quarter", "year"],
      split_by: ["country"],
      kind: "amount",
      scale: SCALE,
      owners_from: ["budget"],
      can_set: true,
      owner_closed: false,
    });
    expect(await budget(api, finance(), key(SPEND))).toEqual({
      record_type: BUDGET.name,
      grains: ["month", "quarter", "year"],
      split_by: ["channel"],
      kind: "amount",
      scale: SCALE,
      owners_from: ["budget"],
      can_set: false,
      owner_closed: false,
    });
  });

  it("gives a plain reader and the action's own roles no right to set", async () => {
    for (const roles of [["viewer"], ["viewer", "account_manager"]])
      expect((await budget(api, as(1, roles), key(SALES)))?.can_set).toBe(
        false,
      );
  });

  it("lets admin set any listed metric", async () => {
    expect((await budget(api, as(2, ["admin"]), key(SPEND)))?.can_set).toBe(
      true,
    );
  });

  it("is false for an owner where the action is kept for admin, and true for admin", async () => {
    const closed = createMetricBudget(
      real,
      {
        ...CATALOG,
        actions: [...RECORD_ACTIONS, { ...SET_BUDGET, roles: ["admin"] }],
      },
      visible,
    );
    expect(await closed(api, finance(), key(SALES))).toMatchObject({
      can_set: false,
      owner_closed: true,
    });
    // Only an owner is told so: anyone else is simply not one.
    expect(await closed(api, as(3, ["viewer"]), key(SALES))).toMatchObject({
      can_set: false,
      owner_closed: false,
    });
    expect((await closed(api, as(2, ["admin"]), key(SALES)))?.can_set).toBe(
      true,
    );
  });

  it("is false where no set_budget action writes the type", async () => {
    const elsewhere = { ...SET_BUDGET, target: { records: "annotation" } };
    for (const actions of [
      [...RECORD_ACTIONS],
      [...RECORD_ACTIONS, elsewhere],
    ]) {
      const missing = createMetricBudget(
        real,
        { ...CATALOG, actions },
        visible,
      );
      expect(await missing(api, as(2, ["admin"]), key(SALES))).toMatchObject({
        can_set: false,
        owner_closed: true,
      });
    }
  });

  it("is false while impersonating, as the write refuses it, even for admin and an owner", async () => {
    const impersonation = {
      id: randomUUID(),
      actor_person_id: writers[0]?.id ?? "",
      actor_session_id: writers[0]?.session ?? "",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    for (const roles of [["admin"], ["viewer", "finance_budget_owner"]])
      expect(
        await budget(api, as(3, roles, { impersonation }), key(SALES)),
      ).toEqual({
        record_type: BUDGET.name,
        grains: ["month", "quarter", "year"],
        split_by: ["country"],
        kind: "amount",
        scale: SCALE,
        owners_from: ["budget"],
        can_set: false,
        owner_closed: false,
      });
  });

  it("agrees with the write for a tagged metric, a bare node, a name in two datasets and an untagged one", async () => {
    // BARE's only node is keyed by the bare name, and TWICE is listed in two
    // datasets: the write reads no tags for either, so the finance tag their
    // nodes carry must not unlock the preview.
    for (const [route, metric, expected] of [
      [key(SALES), SALES, true],
      [BARE, BARE, false],
      [key(TWICE), TWICE, false],
      [key(UNTAGGED), UNTAGGED, false],
    ] as const) {
      const block = await budget(api, finance(), route);
      const written = await store
        .createRecord(
          finance(),
          randomUUID(),
          BUDGET.name,
          month(metric),
          { value: "1" },
          true,
        )
        .then(
          () => true,
          (error: unknown) => {
            if (error instanceof ServiceError && error.code === "forbidden")
              return false;
            throw error;
          },
        );
      expect([route, block?.can_set, written]).toEqual([
        route,
        expected,
        expected,
      ]);
    }
  });

  it("answers null for a metric the type lists only in another dataset", async () => {
    // BORROWED is declared in orders; its only node is in marketing.
    expect(await budget(api, finance(), `marketing.${BORROWED}`)).toBeNull();
  });

  it("gives a type that attaches any metric no tags, as the write does, so only admin sets it", async () => {
    const any: RecordCatalog = {
      actions: CATALOG.actions,
      record_types: [
        ...RECORD_TYPES,
        {
          ...BUDGET,
          attach: {
            metrics: "any",
            date: "period",
            grains: ["month", "quarter", "year"],
          },
        },
      ],
    };
    const { owner: input } = await recordWriteInput(
      api,
      any,
      BUDGET.name,
      SALES,
    );
    expect(input).toEqual({
      owners_from: ["budget"],
      metric: SALES,
      metric_tags: [],
    });
    const anyBudget = createMetricBudget(real, any, visible);
    expect((await anyBudget(api, finance(), key(SALES)))?.can_set).toBe(false);
    expect((await anyBudget(api, as(2, ["admin"]), key(SALES)))?.can_set).toBe(
      true,
    );
  });

  it("answers null for a metric the type does not list, and for a missing one", async () => {
    const unlisted = `owned_unlisted_${suffix}`;
    await owner.query(
      `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
        values ($1,'metric','semantic',$2,'orders',array['orders'],jsonb_build_object('tags','["budget:finance"]'::jsonb))`,
      [`metric:${key(unlisted)}`, unlisted],
    );
    try {
      expect(await budget(api, finance(), key(unlisted))).toBeNull();
    } finally {
      await owner.query("delete from catalog_node where id=$1", [
        `metric:${key(unlisted)}`,
      ]);
    }
    expect(await budget(api, finance(), key(`missing_${suffix}`))).toBeNull();
  });

  it("is false when the authorizer cannot name the basis of an allow", async () => {
    const silent: Authorizer = {
      authorize: (...args) => real.authorize(...args),
      hasAdminPermission: real.hasAdminPermission,
    };
    const quiet = createMetricBudget(silent, CATALOG, visible);
    expect((await quiet(api, as(3, ["admin"]), key(SALES)))?.can_set).toBe(
      false,
    );
  });
});

describe("owners from the metric's folder", () => {
  // owners_from: [domain]: a metric's domain: tag is its place in the
  // catalog's folders, and a role on a folder sets the targets of everything
  // in it and below it. A dot in the tag is two underscores in the role.
  const RETURNS = `owned_returns_${suffix}`;
  const CUSTOMERS = `owned_customers_${suffix}`;
  const FOLDERS: CatalogRecordType = {
    ...BUDGET,
    owners_from: ["domain"],
    split_by: {},
    attach: {
      metrics: [RETURNS, CUSTOMERS].map((metric) => ({
        metric,
        dataset: "orders",
      })),
      date: "period",
      grains: ["month", "quarter", "year"],
    },
  };
  const catalog: RecordCatalog = {
    actions: CATALOG.actions,
    record_types: [...RECORD_TYPES, FOLDERS],
  };
  const folderStore = createRecordStore(api, real, catalog);
  const folderBudget = createMetricBudget(real, catalog, visible);

  beforeAll(async () => {
    await deployRecordTypes(roleUrl("migrator"), [...RECORD_TYPES, FOLDERS]);
    for (const [name, tags] of [
      [RETURNS, ["domain:sales.orders.returns", "rollup:ratio"]],
      [CUSTOMERS, ["domain:customers", "rollup:sum"]],
    ] as const)
      await owner.query(
        `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
          values ($1,'metric','semantic',$2,'orders',array['orders'],jsonb_build_object('tags',$3::jsonb))`,
        [`metric:orders.${name}`, name, JSON.stringify(tags)],
      );
  });
  afterAll(async () => {
    await owner.query("delete from catalog_node where id=any($1::text[])", [
      [RETURNS, CUSTOMERS].map((name) => `metric:orders.${name}`),
    ]);
    await deployRecordTypes(roleUrl("migrator"), [...RECORD_TYPES, BUDGET]);
  });

  /** Whether the write and the tab's answer let these roles set the metric: they must agree. */
  async function maySet(roles: string[], metric: string) {
    const request = randomUUID();
    const person = as(0, roles);
    const written = await folderStore
      .createRecord(person, request, FOLDERS.name, month(metric), {
        value: "1",
      })
      .then(
        () => true,
        (error: unknown) => {
          if (error instanceof ServiceError && error.code === "forbidden")
            return false;
          throw error;
        },
      );
    const block = await folderBudget(api, person, `orders.${metric}`);
    expect([roles, block?.can_set]).toEqual([roles, written]);
    const [row] = await audit(request);
    return {
      written,
      decision: row?.decision,
      matched: (
        row?.after.authorization as { matched_roles: string[] } | undefined
      )?.matched_roles,
    };
  }

  it("lets a role on the folder or any folder above it set the metric, and audits which", async () => {
    for (const role of [
      "sales_budget_owner",
      "sales__orders_budget_owner",
      "sales__orders__returns_budget_owner",
    ])
      expect(await maySet(["viewer", role], RETURNS)).toEqual({
        written: true,
        decision: "allow",
        matched: [role],
      });
  });

  it("refuses a role on a folder below, beside or spelt like it, and one that only reads", async () => {
    for (const role of [
      "sales__orders__returns__late_budget_owner",
      "sales__order_budget_owner",
      "sales__discounts_budget_owner",
      "sales_orders_budget_owner",
      "orders_budget_owner",
      "returns_budget_owner",
      "customers_budget_owner",
      "_budget_owner",
      "sales__budget_owner",
      "sales_viewer",
      "sales__orders_viewer",
    ])
      expect([role, await maySet(["viewer", role], RETURNS)]).toEqual([
        role,
        { written: false, decision: "deny", matched: [] },
      ]);
    expect(
      (await maySet(["viewer", "sales_budget_owner"], CUSTOMERS)).written,
    ).toBe(false);
  });

  it("says a metric that does not sum takes a level, and which tag names its owners", async () => {
    const reader = as(1, ["viewer"]);
    expect(await folderBudget(api, reader, `orders.${RETURNS}`)).toMatchObject({
      kind: "level",
      owners_from: ["domain"],
      can_set: false,
    });
    expect(
      await folderBudget(api, reader, `orders.${CUSTOMERS}`),
    ).toMatchObject({ kind: "amount" });
  });
});
