import { randomUUID } from "node:crypto";
import { noLimit } from "../../test/no-limit.js";
import pg from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  budgetBatchFixture,
  budgetRefusal,
} from "../../test/budget-batches.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { provenValues } from "../../test/metric-values-proof.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import {
  type Authorizer,
  AuthorizerUnavailable,
  createAuthorizer,
} from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionService } from "./actions.js";
import { tagPolicy, type TagPolicy } from "./masking.js";
import { createMetricBudget, openBudget } from "./metric-owners.js";
import type { QueryService } from "./query.js";
import { createRecordService } from "./records.js";
import { createRecordStore } from "./record-store.js";
import { createTargetAccess } from "./target-access.js";

// A metric's target follows the metric's own value: where a policy tag
// withholds the value from a person, every read of its targets is refused as
// the value is, and no write sets one blind. `sales` carries the tag cost,
// which denies every aggregate; `spend` carries none. The person owns both
// budgets, so ownership alone would allow everything below.

const fixture = budgetBatchFixture();
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, fixture.api);
const real = createAuthorizer(cerbosUrl());
const cost = tagPolicy("cost", "What the company pays.", {
  mask: null,
  aggregates: "deny",
});
const catalog = {
  names: () => ["orders"],
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
};
const nodeOf = (metric: string) => `metric:orders.${metric}`;
/** The query service's decision under one policy, on this catalog and Cerbos. */
const proving = (policy: TagPolicy, authorizer: Authorizer, sql?: string) =>
  provenValues({
    pool: fixture.api,
    authorizer,
    policies: () => Promise.resolve(new Map([[policy.tag, policy]])),
    ...(sql !== undefined && { sql }),
  });

function services(
  options: {
    policy?: TagPolicy;
    authorizer?: Authorizer;
    queries?: Pick<QueryService, "queryDataset" | "metricReading"> | null;
  } = {},
) {
  const { policy = cost, authorizer = real } = options;
  const { queries = proving(policy, authorizer) } = options;
  const store = createRecordStore(fixture.api, authorizer, {
    actions: fixture.actions,
    record_types: fixture.types,
  });
  const shared = {
    pool: fixture.api,
    authorizer,
    catalog,
    audit,
    recordTypes: fixture.types,
    tagPolicies: () => Promise.resolve(new Map([[policy.tag, policy]])),
    ...(queries && { queries }),
  };
  return {
    records: createRecordService({ ...shared, store }),
    actions: createActionService({
      assistants: "run_at_once",
      limiter: noLimit,
      ...shared,
      actions: fixture.actions,
      logger,
      records: store,
    }),
    /** The budget block as the metric's page gets it. */
    budget: async (principal: Principal, metric: string) => {
      const block = await createMetricBudget(authorizer, {
        actions: fixture.actions,
        record_types: fixture.types,
      })(fixture.api, principal, `orders.${metric}`);
      return openBudget(
        createTargetAccess(shared),
        logger,
        principal,
        metric,
        // A run failed, which only whoever may set the target is told.
        block && { ...block, waits_for_run: block.can_set },
      );
    },
  };
}

/** The fixture's person, who may set both budgets, with these roles added. */
const person = (...more: string[]): Principal => ({
  ...fixture.principal(),
  roles: ["viewer", "finance_budget_owner", "marketing_budget_owner", ...more],
});
const admin = (): Principal => ({ ...fixture.principal(), roles: ["admin"] });
const window = {
  from: `${fixture.item().attach_from.slice(0, 4)}-01-01`,
  to: `${fixture.item().attach_from.slice(0, 4)}-12-31`,
};
const read = (
  service: ReturnType<typeof services>["records"],
  principal: Principal,
  metric = fixture.sales,
) => service.listByAttachment(principal, "budget", { metric, ...window });
const set = (
  service: ReturnType<typeof services>["actions"],
  principal: Principal,
  body: unknown,
  dryRun = false,
  request: string = randomUUID(),
) => service.run(principal, request, "set_budget", body, dryRun);

const tagged = async (id: string, tags: string[]) => {
  await fixture.owner.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('policy_tags',$2::jsonb) where id=$1",
    [id, JSON.stringify(tags)],
  );
};
const current = async (metric = fixture.sales) =>
  (
    await fixture.store.currentByAttachment(
      "budget",
      metric,
      window.from,
      window.to,
    )
  ).map(({ id, version, fields }) => ({ id, version, value: fields.value }));

let heldId = "";
beforeAll(async () => {
  await fixture.setup();
  for (const metric of [fixture.sales, fixture.spend])
    await fixture.service.run(
      admin(),
      randomUUID(),
      "set_budget",
      { items: [fixture.item("4711.25", "01", metric)] },
      false,
    );
  heldId = (await current())[0]?.id ?? "";
  await tagged(nodeOf(fixture.sales), ["cost"]);
});
beforeEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await fixture.close();
  await auditPool.end();
});

const WITHHELD = { status: 403, code: "masked_field_use", value: "cost" };

describe("a read of targets", () => {
  it("is refused with the value's own refusal where the metric is withheld, and never holds the target", async () => {
    const { records } = services();
    const error = await budgetRefusal(read(records, person()));
    expect(error).toMatchObject({ ...WITHHELD, field: "metric" });
    expect(JSON.stringify([error.message, error.suggestion])).not.toContain(
      "4711",
    );
  });

  it("shows them to a reader of the tag and to admin, and the other metric's to everyone", async () => {
    const { records } = services();
    for (const principal of [person("cost_reader"), admin()])
      expect((await read(records, principal)).records).toMatchObject([
        { fields: { value: "4711.25" } },
      ]);
    expect(
      (await read(records, person(), fixture.spend)).records,
    ).toMatchObject([{ fields: { value: "4711.25" } }]);
  });

  it("answers a withheld target's history as a missing record", async () => {
    const { records } = services();
    const hidden = await budgetRefusal(
      records.history(person(), "budget", heldId),
    );
    const missing = await budgetRefusal(
      records.history(person(), "budget", randomUUID()),
    );
    expect(hidden).toMatchObject({ status: 404, code: missing.code });
    expect(hidden.message).toBe(missing.message);
    expect(
      (await records.history(person("cost_reader"), "budget", heldId)).records,
    ).toHaveLength(1);
  });

  it("is refused, never allowed, when the tag cannot be decided", async () => {
    const decide = (principal: Principal, action: string, resource: never) =>
      action === "unmask"
        ? Promise.reject(new AuthorizerUnavailable())
        : real.authorize(principal, action, resource);
    const { records, actions } = services({
      authorizer: { ...real, authorize: decide },
    });
    expect(
      await budgetRefusal(read(records, person("cost_reader"))),
    ).toMatchObject({ status: 503 });
    const before = await current();
    expect(
      await budgetRefusal(
        set(actions, person("cost_reader"), { items: [fixture.item("1")] }),
      ),
    ).toMatchObject({ status: 503 });
    expect(await current()).toEqual(before);
  });

  it("is refused where the metric's SQL reads a masked column its published tags leave out", async () => {
    // The metric joins on a tagged key, or its definition is newer than the
    // catalog: only the SQL shows it, as it does for a query of the metric.
    const column = "dbt_column:fct_targets_fixture.partner_cost";
    await fixture.owner.query(
      `insert into catalog_node(id,kind,layer,name,attrs)
       values ($1,'dbt_column','mart','partner_cost','{"policy_tags":["cost"]}'::jsonb)`,
      [column],
    );
    // The code its own query is refused with: the column itself is denied.
    const denied = { ...WITHHELD, code: "masked_field_denied" };
    try {
      const { records, actions } = services({
        queries: proving(
          cost,
          real,
          "select sum(t.partner_cost) as value from marts.fct_targets_fixture as t",
        ),
      });
      expect(
        await budgetRefusal(read(records, person(), fixture.spend)),
      ).toMatchObject(denied);
      expect(
        await budgetRefusal(
          set(actions, person(), {
            items: [fixture.item("3", "02", fixture.spend)],
          }),
        ),
      ).toMatchObject(denied);
      expect(
        (await read(records, person("cost_reader"), fixture.spend)).records,
      ).not.toHaveLength(0);
    } finally {
      await fixture.owner.query("delete from catalog_node where id=$1", [
        column,
      ]);
    }
  });

  it("is refused when nothing can prove the value", async () => {
    // A count of the tag's column would be shown and a sum would not: without
    // the query service nothing tells them apart, whatever the metric carries.
    const counted = tagPolicy("cost", "What the company pays.", {
      mask: "sha256",
      aggregates: "count_only",
    });
    const { records } = services({ policy: counted, queries: null });
    for (const metric of [fixture.sales, fixture.spend])
      expect(
        await budgetRefusal(read(records, person(), metric)),
      ).toMatchObject({ status: 503 });
  });

  it("takes the query service's answer for the value when it is given", async () => {
    const asked: string[] = [];
    const queries = (refused: boolean) => ({
      queryDataset: () => Promise.reject(new Error("No query runs")),
      metricReading: async (
        principal: Principal,
        dataset: string,
        metric: string,
      ) => {
        asked.push(`${dataset}.${metric}`);
        const refusal = refused
          ? await budgetRefusal(read(services().records, person()))
          : null;
        return { refusal, masking: { unmasked: [], masked: ["cost"] } };
      },
    });
    expect(
      (await read(services({ queries: queries(false) }).records, person()))
        .records,
    ).toHaveLength(1);
    expect(
      await budgetRefusal(
        read(services({ queries: queries(true) }).records, person()),
      ),
    ).toMatchObject(WITHHELD);
    expect(new Set(asked)).toEqual(new Set([`orders.${fixture.sales}`]));
  });
});

describe("a write of a target", () => {
  it.each([false, true])(
    "by metric is refused blind and changes nothing, dry run %s",
    async (dryRun) => {
      const { actions } = services();
      const before = await current();
      const request = randomUUID();
      const { attach_metric, attach_grain, attach_from, attach_to } =
        fixture.item("5", "03");
      const error = await budgetRefusal(
        set(
          actions,
          person(),
          {
            attach_metric,
            attach_grain,
            attach_from,
            attach_to,
            fields: { value: "5" },
          },
          dryRun,
          request,
        ),
      );
      expect(error).toMatchObject(WITHHELD);
      expect(error.message).toContain("cannot set a target");
      expect(await current()).toEqual(before);
      expect((await fixture.audits(request)).at(-1)).toMatchObject({
        decision: "deny",
        status: "masked_field_use",
        after: { masked: ["cost"] },
      });
    },
  );

  it("has no limits to show, and the refusal records the tag as a press does", async () => {
    const { actions } = services();
    const request = randomUUID();
    const metric = fixture.sales;
    const error = await budgetRefusal(
      actions.limits(person(), request, "set_budget", { metric }),
    );
    expect(error).toMatchObject(WITHHELD);
    expect((await fixture.audits(request)).at(-1)).toMatchObject({
      decision: "deny",
      status: "masked_field_use",
      after: { masked: ["cost"] },
    });
  });

  it("answers a metric that no lookup takes alike for a hidden and an absent action", async () => {
    const { actions } = services();
    const viewer = { ...person(), roles: ["viewer"] };
    const [hidden, absent] = await Promise.all(
      ["set_budget", "absent"].map((name) =>
        budgetRefusal(
          actions.limits(viewer, randomUUID(), name, { metric: "\0" }),
        ),
      ),
    );
    expect(hidden).toMatchObject({ status: 404 });
    expect([hidden?.status, hidden?.code, hidden?.message]).toEqual([
      absent?.status,
      absent?.code,
      absent?.message,
    ]);
  });

  it("in a batch is refused whole, and its answer names no stored value", async () => {
    const { actions } = services();
    const before = [await current(), await current(fixture.spend)];
    for (const replace of [false, true]) {
      const error = await budgetRefusal(
        set(actions, person(), {
          items: [
            fixture.item("7", "01", fixture.spend),
            fixture.item("8", "01", fixture.sales),
          ],
          replace,
        }),
      );
      expect(error).toMatchObject({ status: 403, code: "masked_field_use" });
      expect(JSON.stringify(error)).not.toContain("4711");
    }
    expect([await current(), await current(fixture.spend)]).toEqual(before);
  });

  it("by record id answers as a missing record, for a change and for a hide", async () => {
    const { actions } = services();
    const before = await current();
    for (const rest of [{ fields: { value: "9" } }, { hide: true }]) {
      const held = await budgetRefusal(
        set(actions, person(), { record_id: heldId, ...rest }),
      );
      const missing = await budgetRefusal(
        set(actions, person(), { record_id: randomUUID(), ...rest }),
      );
      expect(held).toMatchObject({ status: 404 });
      expect([held.code, held.message]).toEqual([
        missing.code,
        missing.message,
      ]);
    }
    expect(await current()).toEqual(before);
  });

  it("is open to an owner who reads the tag, and to every owner of the other metric", async () => {
    const { actions } = services();
    await set(actions, person("cost_reader"), {
      items: [fixture.item("10", "05")],
    });
    await set(actions, person(), {
      items: [fixture.item("11", "05", fixture.spend)],
    });
    expect((await current()).map(({ value }) => value)).toContain("10");
    expect((await current(fixture.spend)).map(({ value }) => value)).toContain(
      "11",
    );
  });

  it("is refused blind to a project's own role that may set every target", async () => {
    // Cerbos answers this role as it answers the owners of both budgets, and
    // names it as the role that allowed the write, as a project's rule does.
    const WRITER = "target_writer";
    const decideAs = (principal: Principal) =>
      principal.roles.includes(WRITER) ? person(WRITER) : principal;
    const authorizer: Authorizer = {
      ...real,
      authorize: (principal, action, resources) =>
        real.authorize(
          action === "unmask" ? principal : decideAs(principal),
          action,
          resources,
        ),
      decide: async (principal, action, resource) => {
        if (real.decide === undefined) throw new Error("Missing decide");
        const decided = await real.decide(
          decideAs(principal),
          action,
          resource,
        );
        return principal.roles.includes(WRITER)
          ? { ...decided, outputs: [{ matched_roles: [WRITER] }] }
          : decided;
      },
    };
    const { actions, budget } = services({ authorizer });
    const writer = (...more: string[]): Principal => ({
      ...fixture.principal(),
      roles: ["viewer", WRITER, ...more],
    });
    const before = await current();
    expect(
      await budgetRefusal(
        set(actions, writer(), { items: [fixture.item("12", "06")] }),
      ),
    ).toMatchObject(WITHHELD);
    expect((await budget(writer(), fixture.sales))?.can_set).toBe(false);
    expect(await current()).toEqual(before);
    // The role does set targets: the other metric's, and this one's for a
    // reader of the tag.
    await set(actions, writer(), {
      items: [fixture.item("12", "06", fixture.spend)],
    });
    await set(actions, writer("cost_reader"), {
      items: [fixture.item("12", "06")],
    });
    expect((await current()).map(({ value }) => value)).toContain("12");
  });

  it("is offered by the metric's page only where it would be taken", async () => {
    const { budget } = services();
    const offered = async (principal: Principal, metric = fixture.sales) => {
      const block = await budget(principal, metric);
      expect(block?.waits_for_run).toBe(block?.can_set);
      return block?.can_set;
    };
    expect(await offered(person())).toBe(false);
    expect(await offered(person("cost_reader"))).toBe(true);
    expect(await offered(admin())).toBe(true);
    expect(await offered(person(), fixture.spend)).toBe(true);
    // Undecided offers nothing, and the rest of the block still answers.
    expect(
      await services({ queries: null }).budget(person(), fixture.spend),
    ).toMatchObject({ record_type: "budget", can_set: false });
  });
});
