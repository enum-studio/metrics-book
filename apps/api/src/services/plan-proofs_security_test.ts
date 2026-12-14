import { expect, it } from "vitest";
import type { PlanTags } from "../semantic/masked-plan.js";
import { tagPolicy, type TagPolicy } from "./masking.js";
import {
  PLAN_PROOF_MAX_BYTES,
  PLAN_PROOFS_BUDGET_BYTES,
  PROOFS_PER_CATALOG,
  planProofsKept,
  planProofsRun,
  provedPlan,
} from "./plan-proofs.js";

// A masked plan's proof is kept with its tag catalog (plan-proofs.ts). These
// prove a kept proof is only ever the answer verifyMaskedPlan would give again:
// another policy, decision, catalog, placement or plan proves afresh, a
// refusal is never kept, and a kept proof cannot be changed.

const orders = "orders";
const from = `from marts.${orders} "${orders}"`;
const plans = {
  output: `select "${orders}"."customer_id" as c ${from}`,
  sum: `select "${orders}"."country" as k, sum("${orders}"."total") as n ${from} group by 1`,
  filter: `select count(*) as n ${from} where "${orders}"."customer_id" = '1'`,
  measureFilter: `select "${orders}"."country" as k, count("${orders}"."customer_id") as n ${from} group by 1 having count("${orders}"."customer_id") > 3`,
};

const allowed = tagPolicy("pii", "Customer", {
  mask: "null",
  aggregates: "allowed",
});
const countOnly = tagPolicy("pii", "Customer", {
  mask: "null",
  aggregates: "count_only",
});
const denied = tagPolicy("pii", "Customer", { mask: "deny" });

const columns = new Map([
  ["customer_id", ["pii"]],
  ["total", ["pii"]],
]);
const tags = (
  decided: { masked?: TagPolicy; unmasked?: string[] },
  unattributed: [string, string][] = [],
): PlanTags => ({
  table: (relation) => (relation.name === orders ? columns : undefined),
  byName: columns,
  masked: new Map(decided.masked ? [[decided.masked.tag, decided.masked]] : []),
  unmasked: new Set(decided.unmasked ?? []),
  unattributed: new Map(unattributed),
});
const none = new Map<string, Map<string, string[]>>();

/** How many proofs `work` made verifyMaskedPlan run. */
async function proofsDuring(work: () => Promise<unknown>) {
  const before = planProofsRun();
  await work();
  return planProofsRun() - before;
}

it("keeps a passed proof for the same catalog, plan and decisions", async () => {
  const catalog = {};
  const first = await provedPlan(
    catalog,
    plans.sum,
    tags({ masked: allowed }),
    none,
  );
  let again: unknown;
  expect(
    await proofsDuring(async () => {
      again = await provedPlan(
        catalog,
        plans.sum,
        tags({ masked: allowed }),
        none,
      );
    }),
  ).toBe(0);
  expect(again).toBe(first);
});

it("never reuses a proof once the masked tag's policy changes", async () => {
  const catalog = {};
  await provedPlan(catalog, plans.sum, tags({ masked: allowed }), none);
  // The same catalog object, the same plan: only the policy differs.
  await expect(
    provedPlan(catalog, plans.sum, tags({ masked: countOnly }), none),
  ).rejects.toMatchObject({ status: 403, code: "masked_field_use" });
  await expect(
    provedPlan(catalog, plans.output, tags({ masked: denied }), none),
  ).rejects.toMatchObject({ status: 403, code: "masked_field_denied" });
});

it("never reuses a proof across tag decisions", async () => {
  const catalog = {};
  // Unmasked, the filter on the customer passes; masked for the next reader,
  // the same plan is refused.
  await provedPlan(catalog, plans.filter, tags({ unmasked: ["pii"] }), none);
  await expect(
    provedPlan(catalog, plans.filter, tags({ masked: allowed }), none),
  ).rejects.toMatchObject({ status: 403, code: "masked_field_filter" });
  // With the same masked tag, a column whose tag one reader may unmask and
  // another has not had decided is refused for the second.
  const split = new Map([
    ["customer_id", ["pii"]],
    ["total", ["finance"]],
  ]);
  const finance = tagPolicy("finance", "Money", {
    mask: "null",
    aggregates: "allowed",
  });
  const decided = (unmasked: string[]): PlanTags => ({
    table: (relation) => (relation.name === orders ? split : undefined),
    byName: split,
    masked: new Map([["finance", finance]]),
    unmasked: new Set(unmasked),
  });
  const both = `select "${orders}"."customer_id" as c, "${orders}"."total" as t ${from}`;
  await provedPlan(catalog, both, decided(["pii"]), none);
  await expect(
    provedPlan(catalog, both, decided([]), none),
  ).rejects.toMatchObject({ status: 403, code: "masked_field_use" });
});

it("never reuses a proof across catalogs", async () => {
  const kept = {};
  await provedPlan(kept, plans.sum, tags({ masked: allowed }), none);
  expect(
    await proofsDuring(() =>
      provedPlan({}, plans.sum, tags({ masked: allowed }), none),
    ),
  ).toBe(1);
});

it("never reuses a proof across placements, unattributed tags or plans", async () => {
  const catalog = {};
  await provedPlan(
    catalog,
    plans.measureFilter,
    tags({ masked: allowed }),
    none,
  );
  // A header proof that places the tag on more columns proves again.
  const placed = new Map([[orders, new Map([["country", ["pii"]]])]]);
  expect(
    await proofsDuring(() =>
      provedPlan(
        catalog,
        plans.measureFilter,
        tags({ masked: allowed }),
        placed,
      ),
    ),
  ).toBe(1);
  // A masked semantic tag no column carries may be any aggregate, so a
  // filter or sort on one is refused, not served from the proof without it.
  for (const shape of ["having count(*) > 3", "order by 2"]) {
    const counted = `select "${orders}"."country" as k, count(*) as n ${from} group by 1 ${shape}`;
    await provedPlan(catalog, counted, tags({ masked: countOnly }), none);
    await expect(
      provedPlan(
        catalog,
        counted,
        tags({ masked: countOnly }, [["pii", "orders.customers"]]),
        none,
      ),
    ).rejects.toMatchObject({ status: 403 });
  }
  expect(
    await proofsDuring(() =>
      provedPlan(catalog, plans.output, tags({ masked: allowed }), none),
    ),
  ).toBe(1);
});

it("never keeps a refusal", async () => {
  const catalog = {};
  const refused = () =>
    provedPlan(catalog, plans.filter, tags({ masked: allowed }), none);
  expect(
    await proofsDuring(async () => {
      await expect(refused()).rejects.toMatchObject({ status: 403 });
      await expect(refused()).rejects.toMatchObject({ status: 403 });
    }),
  ).toBe(2);
});

it("hands out a kept proof no caller can change", async () => {
  const catalog = {};
  const outputs = await provedPlan(
    catalog,
    plans.sum,
    tags({ masked: allowed }),
    none,
  );
  expect(() => {
    (outputs as unknown[]).push({});
  }).toThrow(TypeError);
  expect(() => {
    (outputs[1]?.masked as string[]).push("other");
  }).toThrow(TypeError);
  const again = await provedPlan(
    catalog,
    plans.sum,
    tags({ masked: allowed }),
    none,
  );
  expect(again).toEqual(outputs);
});

it("keeps at most PROOFS_PER_CATALOG proofs per catalog, the longest unused going first", async () => {
  const catalog = {};
  const masked = tags({ masked: allowed });
  const plan = (n: number) =>
    `select "${orders}"."country" as k, sum("${orders}"."total") + ${String(n)} as n ${from} group by 1`;
  for (let n = 0; n < PROOFS_PER_CATALOG; n++)
    await provedPlan(catalog, plan(n), masked, none);
  // Plan 0, the first kept, is used again before the catalog is full.
  expect(
    await proofsDuring(() => provedPlan(catalog, plan(0), masked, none)),
  ).toBe(0);
  await provedPlan(catalog, plan(PROOFS_PER_CATALOG), masked, none);
  // Plan 1, unused since it was kept, went for the newest; plan 0 and the
  // newest are still kept.
  expect(
    await proofsDuring(async () => {
      await provedPlan(catalog, plan(PROOFS_PER_CATALOG), masked, none);
      await provedPlan(catalog, plan(0), masked, none);
    }),
  ).toBe(0);
  expect(
    await proofsDuring(() => provedPlan(catalog, plan(1), masked, none)),
  ).toBe(1);
});

it("keeps every proof of a catalog's first proofs run side by side", async () => {
  const catalog = {};
  const masked = tags({ masked: allowed });
  await Promise.all([
    provedPlan(catalog, plans.sum, masked, none),
    provedPlan(catalog, plans.output, masked, none),
  ]);
  expect(
    await proofsDuring(async () => {
      await provedPlan(catalog, plans.sum, masked, none);
      await provedPlan(catalog, plans.output, masked, none);
    }),
  ).toBe(0);
});

it("never reuses a proof made without the unmasked tags for one made with them", async () => {
  const catalog = {};
  const split = new Map([
    ["customer_id", ["pii"]],
    ["total", ["finance"]],
  ]);
  const finance = tagPolicy("finance", "Money", {
    mask: "null",
    aggregates: "allowed",
  });
  const decided = (unmasked?: Set<string>): PlanTags => ({
    table: (relation) => (relation.name === orders ? split : undefined),
    byName: split,
    masked: new Map([["finance", finance]]),
    ...(unmasked && { unmasked }),
  });
  const both = `select "${orders}"."customer_id" as c, "${orders}"."total" as t ${from}`;
  // Without the unmasked tags, an undecided tag is not refused; with an empty
  // set of them, the same column is.
  await provedPlan(catalog, both, decided(), none);
  await expect(
    provedPlan(catalog, both, decided(new Set()), none),
  ).rejects.toMatchObject({ status: 403, code: "masked_field_use" });
});

/** A plan of `outputs` columns, each reading `reads` columns. */
const wide = (outputs: number, reads: number, salt = 0) =>
  `select ${Array.from(
    { length: outputs },
    (_, output) =>
      `coalesce(${Array.from(
        { length: reads },
        (_, read) => `"${orders}"."c${String(read)}"`,
      ).join(", ")}) as o${String(output)}_${String(salt)}`,
  ).join(", ")} ${from}`;

it("never keeps a proof above PLAN_PROOF_MAX_BYTES", async () => {
  const catalog = {};
  const plan = wide(80, 80);
  const kept = planProofsKept().proofs;
  expect(
    await proofsDuring(async () => {
      await provedPlan(catalog, plan, tags({ masked: allowed }), none);
      await provedPlan(catalog, plan, tags({ masked: allowed }), none);
    }),
  ).toBe(2);
  expect(planProofsKept().proofs).toBe(kept);
});

it("keeps every catalog's proofs within PLAN_PROOFS_BUDGET_BYTES, the longest unused going first", async () => {
  // Proofs just under the per-proof limit, each under a catalog of its own,
  // enough to pass the budget twice over whatever earlier tests kept.
  const plan = (salt: number) => wide(40, 40, salt);
  const masked = tags({ masked: allowed });
  const catalogs = [{}, {}];
  const before = planProofsKept().bytes;
  await provedPlan(catalogs[0] ?? {}, plan(0), masked, none);
  const one = planProofsKept().bytes - before;
  expect(one).toBeGreaterThan(PLAN_PROOF_MAX_BYTES / 2);
  expect(one).toBeLessThan(PLAN_PROOF_MAX_BYTES);
  await provedPlan(catalogs[1] ?? {}, plan(1), masked, none);
  const fillers = 2 * Math.ceil(PLAN_PROOFS_BUDGET_BYTES / one);
  for (let salt = 2; salt < fillers; salt++) {
    const catalog = {};
    catalogs.push(catalog);
    await provedPlan(catalog, plan(salt), masked, none);
    // The first proof, used after every new one, is never the longest unused.
    expect(
      await proofsDuring(() =>
        provedPlan(catalogs[0] ?? {}, plan(0), masked, none),
      ),
    ).toBe(0);
    expect(planProofsKept().bytes).toBeLessThanOrEqual(
      PLAN_PROOFS_BUDGET_BYTES,
    );
  }
  // The second, never used again, went long ago; the newest is kept.
  expect(
    await proofsDuring(() =>
      provedPlan(catalogs[fillers - 1] ?? {}, plan(fillers - 1), masked, none),
    ),
  ).toBe(0);
  expect(
    await proofsDuring(() =>
      provedPlan(catalogs[1] ?? {}, plan(1), masked, none),
    ),
  ).toBe(1);
});
