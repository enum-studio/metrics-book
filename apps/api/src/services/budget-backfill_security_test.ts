import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  budgetBatchFixture,
  budgetRefusal,
} from "../../test/budget-batches.js";
import { monthEnd, monthStart } from "../../test/records.js";
import type { Principal } from "../access/principal.js";
import type { BudgetItem } from "./record-store.js";

// Backfill fills a closed period that has no target, under the record type's
// backfill action, as a person, all or none, and never changes a closed target
// (rules 3, 5, 14 and 15). Real Postgres, the shipped Cerbos policy, no mocks.

const fixture = budgetBatchFixture();
beforeAll(() => fixture.setup());
afterAll(() => fixture.close());

/** An item for the month `back` months before the current one, which has closed. */
const closed = (
  value: string,
  back: number,
  metric = fixture.sales,
): BudgetItem => ({
  ...fixture.item(value, "01", metric),
  attach_from: monthStart(-back),
  attach_to: monthEnd(-back),
});

const run = (
  principal: Principal,
  items: BudgetItem[],
  options: { backfill?: boolean; dryRun?: boolean; request?: string } = {},
) =>
  fixture.service.run(
    principal,
    options.request ?? randomUUID(),
    "set_budget",
    { items, ...(options.backfill && { backfill: true }) },
    options.dryRun ?? false,
  );

const as = (roles: string[]): Principal => ({
  ...fixture.principal(),
  roles,
});

describe("without the backfill flag", () => {
  it("refuses a closed period as before, and the suggestion names the flag", async () => {
    const before = await fixture.count();
    const error = await budgetRefusal(run(as(["admin"]), [closed("100", 2)]));
    expect(error).toMatchObject({
      code: "records.period_closed",
      field: "items[0].attach_from",
    });
    expect(error.suggestion).toContain("backfill");
    expect(await fixture.count()).toBe(before);
  });
});

describe("with the backfill flag", () => {
  it("lets the metric's budget owner fill closed periods, and audits each item as a backfill", async () => {
    const request = randomUUID();
    const before = await fixture.count();
    const answer = await run(
      fixture.principal(),
      [closed("100", 3), closed("110", 4)],
      { backfill: true, request },
    );
    expect(answer.counts).toMatchObject({ new: 2, total: 2 });
    expect(await fixture.count()).toBe(before + 2);
    const audits = (await fixture.audits(request)).filter(
      (row) => row.resource_kind === "record",
    );
    expect(audits).toHaveLength(2);
    for (const row of audits)
      expect(row).toMatchObject({
        decision: "allow",
        after: expect.objectContaining({
          backfill: true,
          authorization: expect.objectContaining({
            backfill: true,
            matched_roles: ["finance_budget_owner"],
          }) as unknown,
        }) as unknown,
      });
  });

  it("lets admin fill a closed period of any metric", async () => {
    const answer = await run(as(["admin"]), [closed("5", 5, fixture.spend)], {
      backfill: true,
    });
    expect(answer.counts).toMatchObject({ new: 1 });
  });

  it("shows what would be filled with a dry run, and writes nothing", async () => {
    const before = await fixture.count();
    const answer = await run(fixture.principal(), [closed("100", 6)], {
      backfill: true,
      dryRun: true,
    });
    expect(answer).toMatchObject({
      status: "dry_run",
      counts: { new: 1 },
    });
    expect(await fixture.count()).toBe(before);
  });

  it("writes an open period beside a closed one, deciding the open one as a write", async () => {
    const before = await fixture.count();
    const answer = await run(
      fixture.principal(),
      [closed("100", 7), fixture.item("50", "03")],
      { backfill: true },
    );
    expect(answer.counts).toMatchObject({ new: 2, total: 2 });
    expect(await fixture.count()).toBe(before + 2);
    // Postgres marks the item it wrote as a backfill, and only that one.
    expect(answer.changes?.map((change) => change.backfill)).toEqual([
      true,
      undefined,
    ]);
  });

  it("shows a viewer no such action and writes nothing", async () => {
    const before = await fixture.count();
    const error = await budgetRefusal(
      run(as(["viewer"]), [closed("100", 8)], { backfill: true }),
    );
    expect(error.code).toBe("action_not_found");
    expect(await fixture.count()).toBe(before);
  });

  it("refuses the owner of another team's metric, audits the denied backfill and writes nothing", async () => {
    const before = await fixture.count();
    const request = randomUUID();
    const error = await budgetRefusal(
      run(as(["viewer", "marketing_budget_owner"]), [closed("100", 8)], {
        backfill: true,
        request,
      }),
    );
    expect(error.code).toBe("forbidden");
    expect(await fixture.count()).toBe(before);
    const audits = await fixture.audits(request);
    expect(audits.filter((row) => row.resource_kind === "record")).toEqual([]);
    expect(audits).toContainEqual(
      expect.objectContaining({
        decision: "deny",
        resource_kind: "record_type",
        after: expect.objectContaining({
          authorization: expect.objectContaining({
            backfill: true,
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
    const error = await budgetRefusal(
      run(principal, [closed("100", 8)], { backfill: true }),
    );
    expect(error.code).toBe("access.person_required");
    expect(await fixture.count()).toBe(before);
  });
});

describe("a closed period that already has a target", () => {
  it("refuses with records.period_closed_has_target, and writes none of the batch", async () => {
    await run(fixture.principal(), [closed("100", 9)], { backfill: true });
    const before = await fixture.count();
    const error = await budgetRefusal(
      run(fixture.principal(), [closed("300", 10), closed("200", 9)], {
        backfill: true,
      }),
    );
    expect(error).toMatchObject({
      code: "records.period_closed_has_target",
      field: "items[1].attach_from",
    });
    expect(error.suggestion).toBeTruthy();
    expect(await fixture.count()).toBe(before);
    const [stored] = await fixture.store.currentByAttachment(
      "budget",
      fixture.sales,
      monthStart(-9),
      monthEnd(-9),
    );
    expect(stored).toMatchObject({ version: 1, fields: { value: "100" } });
  });

  it("refuses setting the same number again, as it refuses any change", async () => {
    await run(fixture.principal(), [closed("100", 11)], { backfill: true });
    const error = await budgetRefusal(
      run(fixture.principal(), [closed("100", 11)], { backfill: true }),
    );
    expect(error.code).toBe("records.period_closed_has_target");
  });

  it("is not replaced by days: replace still refuses a closed target", async () => {
    await run(fixture.principal(), [closed("100", 12)], { backfill: true });
    const before = await fixture.count();
    const error = await budgetRefusal(
      fixture.service.run(
        as(["admin"]),
        randomUUID(),
        "set_budget",
        {
          items: Array.from(
            { length: Number(monthEnd(-12).slice(-2)) },
            (_, index) => {
              const day = `${monthStart(-12).slice(0, 8)}${String(index + 1).padStart(2, "0")}`;
              return {
                ...closed("1", 12),
                attach_grain: "day",
                attach_from: day,
                attach_to: day,
              };
            },
          ),
          replace: true,
          backfill: true,
        },
        false,
      ),
    );
    expect([
      "records.period_closed",
      "records.period_closed_has_target",
    ]).toContain(error.code);
    expect(await fixture.count()).toBe(before);
  });
});
