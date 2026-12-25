import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  budgetBatchFixture,
  budgetRefusal,
} from "../../test/budget-batches.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { createAuthorizer, type Question } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionService } from "./actions.js";

const fixture = budgetBatchFixture();
beforeAll(() => fixture.setup());
afterAll(() => fixture.close());

it("writes nothing when one item belongs to another team and keeps its denied decision audit", async () => {
  const request = randomUUID();
  await fixture.service.run(
    fixture.principal(),
    randomUUID(),
    "set_budget",
    { items: [fixture.item("100")] },
    false,
  );
  const before = await fixture.count();
  fixture.decisions.length = 0;
  const error = await budgetRefusal(
    fixture.service.run(
      fixture.principal(),
      request,
      "set_budget",
      {
        items: [fixture.item("120"), fixture.item("200", "02", fixture.spend)],
      },
      false,
    ),
  );
  expect(error).toMatchObject({ code: "forbidden", field: "items[1].type" });
  expect(fixture.decisions).toEqual([fixture.sales, fixture.spend]);
  expect(await fixture.count()).toBe(before);
  const [stored] = await fixture.store.currentByAttachment(
    "budget",
    fixture.sales,
    fixture.item().attach_from,
    fixture.item().attach_to,
  );
  expect(stored).toMatchObject({ version: 1, fields: { value: "100" } });
  const audits = await fixture.audits(request);
  expect(audits.filter((row) => row.resource_kind === "record")).toEqual([]);
  expect(audits).toContainEqual(
    expect.objectContaining({
      decision: "deny",
      resource_kind: "record_type",
      after: expect.objectContaining({
        authorization: expect.objectContaining({
          metric: fixture.spend,
          matched_roles: [],
        }) as unknown,
      }) as unknown,
    }) as unknown,
  );
});

it("refuses a service account, even with admin and budget-owner roles", async () => {
  const before = await fixture.count();
  const principal: Principal = {
    kind: "service_account",
    id: "budget_robot",
    roles: ["admin", "finance_budget_owner"],
    attributes: {},
    via: "api",
    client_id: "sa:budget_robot",
  };
  const request = randomUUID();
  const error = await budgetRefusal(
    fixture.service.run(
      principal,
      request,
      "set_budget",
      { items: [fixture.item()] },
      false,
    ),
  );
  expect(error.code).toBe("access.person_required");
  expect(await fixture.count()).toBe(before);
  expect(
    (await fixture.audits(request)).some((row) => row.decision === "deny"),
  ).toBe(true);
});

it("refuses an impersonating admin before a record decision or write", async () => {
  const before = await fixture.count();
  const principal = fixture.principal();
  const impersonating: Principal = {
    ...principal,
    roles: ["admin"],
    impersonation: {
      id: randomUUID(),
      actor_person_id: principal.id,
      actor_session_id: principal.connection?.id ?? "",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  };
  // A real impersonation audit needs its database-bound actor and target sessions.
  // The store is the write boundary and rejects impersonation before touching SQL.
  const error = await budgetRefusal(
    fixture.store.setBudgetBatch(impersonating, randomUUID(), [fixture.item()]),
  );
  expect(error.code).toBe("access.impersonation_read_only");
  expect(await fixture.count()).toBe(before);
});

it("refuses stronger isolation levels for direct budget sets, including unchanged periods", async () => {
  const principal = fixture.principal();
  for (const begin of [
    "begin isolation level repeatable read",
    "begin isolation level serializable",
  ]) {
    const client = await fixture.api.connect();
    try {
      await client.query(begin);
      const target = fixture.item("100");
      const { fields, ...attachment } = target;
      const error: unknown = await client
        .query(
          "select record_budget_set('person',$1,$2,'browser',null,'session',$3,$4,'allow','create','budget',null,$5,$6,$7)",
          [
            principal.id,
            principal.roles,
            principal.connection?.id,
            randomUUID(),
            JSON.stringify(attachment),
            JSON.stringify(fields),
            JSON.stringify({
              owners_from: ["budget"],
              metric: fixture.sales,
              metric_tags: ["budget:finance", "rollup:sum"],
              matched_roles: ["finance_budget_owner"],
            }),
          ],
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(error).toMatchObject({
        code: "25000",
        constraint: "record_period_isolation",
      });
    } finally {
      await client.query("rollback");
      client.release();
    }
  }
});

it("refuses oversized integer and fraction text before any item decision and closes the audit", async () => {
  for (const value of ["9".repeat(140_000), `0.${"1".repeat(140_000)}`]) {
    for (const [body, field] of [
      [
        { items: [fixture.item("100", "11"), fixture.item(value, "12")] },
        "items[1].value",
      ],
      [fixture.item(value, "12"), "value"],
    ] as const) {
      const before = await fixture.count();
      const request = randomUUID();
      fixture.decisions.length = 0;
      const error = await budgetRefusal(
        fixture.service.run(
          fixture.principal(),
          request,
          "set_budget",
          body,
          false,
        ),
      );
      expect(error).toMatchObject({
        code: "records.field_out_of_range",
        field,
        value: value.replace(/[^0-9]/gu, "").length,
      });
      expect(error.rule).toBeTruthy();
      expect(error.suggestion).toBeTruthy();
      expect(fixture.decisions).toEqual([]);
      expect(await fixture.count()).toBe(before);
      expect(await fixture.audits(request)).toEqual([
        expect.objectContaining({
          decision: "deny",
          resource_kind: "action",
          status: "records.field_out_of_range",
        }) as unknown,
      ]);
    }
  }
});

it("refuses duplicate totals and split targets with both indexes before any record decision", async () => {
  for (const narrow of [undefined, { country: "DK" }]) {
    const before = await fixture.count();
    const request = randomUUID();
    fixture.decisions.length = 0;
    const error = await budgetRefusal(
      fixture.service.run(
        fixture.principal(),
        request,
        "set_budget",
        {
          items: [
            fixture.item("100", "10", fixture.sales, narrow),
            fixture.item("200", "10", fixture.sales, narrow),
          ],
        },
        false,
      ),
    );
    expect(error).toMatchObject({
      code: "actions.batch_duplicate",
      field: "items[1]",
      value: 1,
    });
    expect(error.rule).toContain("items[0]");
    expect(error.rule).toContain("items[1]");
    expect(error.suggestion).toContain("items[0]");
    expect(fixture.decisions).toEqual([]);
    expect(await fixture.count()).toBe(before);
    expect(await fixture.audits(request)).toEqual([
      expect.objectContaining({
        decision: "deny",
        resource_kind: "action",
        status: "actions.batch_duplicate",
      }) as unknown,
    ]);
  }
});

it("keeps a hidden single budget action indistinguishable from a missing action on invalid input", async () => {
  const principal: Principal = { ...fixture.principal(), roles: ["viewer"] };
  const body = { ...fixture.item(), fields: { value: "9".repeat(140_000) } };
  const hidden = await budgetRefusal(
    fixture.service.run(principal, randomUUID(), "set_budget", body, false),
  );
  const missing = await budgetRefusal(
    fixture.service.run(
      principal,
      randomUUID(),
      "missing_budget_action",
      body,
      false,
    ),
  );
  expect([
    hidden.status,
    hidden.code,
    hidden.message,
    hidden.field,
    hidden.value,
    hidden.rule,
    hidden.suggestion,
  ]).toEqual([
    missing.status,
    missing.code,
    missing.message,
    missing.field,
    missing.value,
    missing.rule,
    missing.suggestion,
  ]);
  expect(hidden.code).toBe("action_not_found");
});

it("hides single budget actions without dataset query access for valid and oversized values alike", async () => {
  const principal: Principal = {
    ...fixture.principal(),
    roles: ["finance_budget_owner"],
  };
  const before = await fixture.count();
  const outcomes = [];
  fixture.decisions.length = 0;
  for (const value of ["100.25", "9".repeat(39)]) {
    const request = randomUUID();
    const error = await budgetRefusal(
      fixture.service.run(
        principal,
        request,
        "set_budget",
        fixture.item(value, "12"),
        false,
      ),
    );
    expect(error.code).toBe("action_not_found");
    const { rows } = await fixture.owner.query<Record<string, unknown>>(
      "select action,resource_kind,resource_id,decision,reason,dataset,status,after from audit_event where request_id=$1 order by id",
      [request],
    );
    expect(rows).toEqual([
      expect.objectContaining({
        resource_kind: "action",
        resource_id: "set_budget",
        decision: "deny",
        status: "action_not_found",
        reason: "dataset_not_queryable",
      }) as unknown,
    ]);
    outcomes.push({
      error: [
        error.status,
        error.code,
        error.message,
        error.field,
        error.value,
        error.rule,
        error.suggestion,
      ],
      audits: rows,
    });
  }
  expect(outcomes[0]).toEqual(outcomes[1]);
  expect(fixture.decisions).toEqual([]);
  expect(await fixture.count()).toBe(before);
});

it("hides no budget that the action's own policy was not asked about", async () => {
  const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  try {
    const asked: Question[] = [];
    const own = createActionService({
      assistants: "run_at_once",
      limiter: noLimit,
      logger,
      actions: fixture.actions.map((each) => ({
        ...each,
        policy: "budgets",
        decide_on: { fields: ["value"] },
      })),
      recordTypes: fixture.types,
      pool: fixture.api,
      authorizer: {
        ...createAuthorizer(cerbosUrl()),
        ask: (question) => {
          asked.push(question);
          return Promise.resolve({ allowed: true, outputs: [] });
        },
      },
      records: fixture.store,
      audit: createAuditLog(auditPool, fixture.api),
      catalog: {
        names: () => ["orders"],
        attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      },
    });
    const send = (replace: boolean, dryRun: boolean) =>
      own.run(
        fixture.principal(),
        randomUUID(),
        "set_budget",
        { items: fixture.days("09"), replace },
        dryRun,
      );
    await fixture.service.run(
      fixture.principal(),
      randomUUID(),
      "set_budget",
      { items: [fixture.item("310", "09")] },
      false,
    );
    const before = await fixture.count();
    for (const dryRun of [true, false])
      expect(await budgetRefusal(send(true, dryRun))).toMatchObject({
        status: 400,
        code: "invalid_body",
        field: "replace",
      });
    expect(await fixture.count()).toBe(before);
    const [month] = await fixture.store.currentByAttachment(
      "budget",
      fixture.sales,
      fixture.item("0", "09").attach_from,
      fixture.item("0", "09").attach_to,
    );
    expect(month).toMatchObject({ hidden: false, attach_grain: "month" });
    // Without it the batch is the policy's to decide, and a period may be taken.
    asked.length = 0;
    const answer = await own.run(
      fixture.principal(),
      randomUUID(),
      "set_budget",
      { items: [fixture.item("320", "09")], replace: false },
      false,
    );
    expect(answer.counts?.changed).toBe(1);
    expect(asked.map(({ resource }) => resource.attr)).toEqual([
      expect.objectContaining({ does: "update", fields: { value: 320 } }),
    ]);
  } finally {
    await auditPool.end();
  }
});
