/**
 * The number proves itself: whatever is stated of an action's policy, `submit`
 * says yes at it and no one step past it, in the pinned Cerbos. A rule that
 * cannot be read exactly states no number.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { type Asker, submitQuestion } from "../access/action-question.js";
import {
  type AttributeValue,
  type Authorizer,
  createAuthorizer,
} from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { PlainLimit } from "../access/plan-limits.js";
import type { Principal } from "../access/principal.js";
import { capsOf, limitsAnswer, limitsOf } from "./action-limits-shown.js";

const AMOUNT = "R.attr.fields.amount";
const DANISH = 'R.attr.row.country == "DK"';
const SUM = "R.attr.totals.refunded";
const TIMES = "R.attr.totals.times";
type Rule = { when: string[]; effect?: "DENY"; role?: string };
/** Each rule's conditions must all hold. */
const POLICIES: Record<string, Rule[]> = {
  at_most: [{ when: [`${AMOUNT} <= 1000.0`] }],
  under: [{ when: [`${AMOUNT} < 1000.0`] }],
  turned: [{ when: [`1000.0 >= ${AMOUNT}`] }],
  tightest: [{ when: [`${AMOUNT} <= 1000.0`, `${AMOUNT} < 500.0`] }],
  own_number: [{ when: [`${AMOUNT} <= P.attr.refund_limit`] }],
  two_numbers: [
    { when: [`${AMOUNT} <= 1000.0`, `${AMOUNT} <= P.attr.refund_limit`] },
  ],
  per_role: [
    { when: [`${AMOUNT} <= 200.0`] },
    { when: [`${AMOUNT} <= 1000.0`], role: "lead" },
  ],
  lead_free: [{ when: [`${AMOUNT} <= 1000.0 || "lead" in P.roles`] }],
  per_door: [
    {
      when: [
        `(P.attr.asked_via == "assistant" && ${AMOUNT} <= 200.0) || (P.attr.asked_via != "assistant" && ${AMOUNT} <= 1000.0)`,
      ],
    },
  ],
  least: [{ when: [`${AMOUNT} <= 1000.0`, `${AMOUNT} >= 10.0`] }],
  per_row: [
    {
      when: [
        `(${DANISH} && ${AMOUNT} <= 1000.0) || (R.attr.row.country != "DK" && ${AMOUNT} <= 200.0)`,
      ],
    },
  ],
  of_row: [{ when: [`${AMOUNT} <= R.attr.row.total`] }],
  markets: [
    { when: [`${AMOUNT} <= 1000.0`, "R.attr.row.country in P.attr.markets"] },
  ],
  function: [
    { when: [`${AMOUNT} <= 1000.0`, `double(int(${AMOUNT})) == ${AMOUNT}`] },
  ],
  denied_above: [
    { when: [`${AMOUNT} <= 1000.0`] },
    { when: [`${AMOUNT} > 500.0`], effect: "DENY" },
  ],
  never: [{ when: ['"nobody" in P.roles', `${AMOUNT} <= 1000.0`] }],
  listed: [
    { when: [`${AMOUNT} <= 1000.0`, `${AMOUNT} in [50.0, 100.0, 2000.0]`] },
  ],
  exactly: [{ when: [`${AMOUNT} == 1000.0`] }],
  lacking: [
    { when: [`${AMOUNT} <= 1000.0`, "R.attr.row.team == P.attr.team"] },
  ],
  by_kind: [
    { when: ['R.attr.does == "update"', `${AMOUNT} <= 200.0`] },
    { when: ['R.attr.does == "create"', `${AMOUNT} <= 1000.0`] },
  ],
  sum: [{ when: [`${AMOUNT} <= 1000.0`, `${SUM} <= 5000.0`] }],
  sum_under: [{ when: [`${SUM} < 5000.0`] }],
  sum_own: [{ when: [`${SUM} <= P.attr.daily`] }],
  sum_per_role: [
    { when: [`${SUM} <= 500.0`] },
    { when: [`${SUM} <= 5000.0`], role: "lead" },
  ],
  count: [{ when: [`${TIMES} <= 3.0`] }],
  sum_or: [{ when: [`${AMOUNT} <= 1000.0`, `${SUM} <= 5000.0 || ${DANISH}`] }],
  sum_function: [
    { when: [`${AMOUNT} <= 1000.0`, `double(int(${SUM})) <= 5000.0`] },
  ],
  update_only: [{ when: ['R.attr.does == "update"', `${AMOUNT} <= 200.0`] }],
};
const policy = (version: string, rules: Rule[]) => `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: ${version}
  rules:
${rules
  .map(
    ({ when, effect = "ALLOW", role = "support" }) => `    - actions: [submit]
      effect: EFFECT_${effect}
      roles: [${role}]
      condition:
        match:
          all:
            of:
${when.map((each) => `              - expr: '${each}'`).join("\n")}
`,
  )
  .join("")}`;

let cerbos: PolicyCerbos;
let authorizer: Authorizer;
beforeAll(() => {
  cerbos = startCerbosPolicy(
    {},
    Object.fromEntries(
      Object.entries(POLICIES).map(([name, rules]) => [
        `actions/${name}.yaml`,
        policy(name, rules),
      ]),
    ),
  );
  authorizer = createAuthorizer(cerbos.url);
}, 120_000);
afterAll(() => {
  cerbos.close();
});

type Who = {
  roles?: string[];
  attributes?: Principal["attributes"];
  via?: Asker["asked_via"];
};
type Row = Record<string, AttributeValue>;
const COLUMNS: Record<string, string[]> = {
  per_row: ["country"],
  of_row: ["total"],
  markets: ["country"],
  lacking: ["team"],
};
const action = (name: string): CatalogAction => ({
  name: "refund",
  label: "Refund",
  entity: "orders.order_id",
  roles: ["support"],
  policy: name,
  decide_on: {
    fields: ["amount"],
    row: (COLUMNS[name] ?? []).map((column) => `orders.${column}`),
  },
  fields: [{ name: "amount", type: "number", unit: "EUR" }],
  target: { connection: "shop", operation: "refund" },
});
const question = (
  name: string,
  { roles = ["support"], attributes = {}, via = "browser" }: Who,
  row: Row,
  amount?: number,
) =>
  submitQuestion(
    action(name),
    name,
    "update",
    { id: "u1", kind: "person", roles, attributes },
    { email: null, via, asked_via: via },
    amount === undefined ? {} : { amount },
    row,
  );
const limits = async (name: string, who: Who = {}, row?: Row) =>
  limitsAnswer(
    action(name),
    await limitsOf(authorizer, action(name), question(name, who, row ?? {}), {
      rowKnown: row !== undefined,
      rowMissing: false,
    }),
    null,
    row !== undefined,
  );
const submit = async (name: string, who: Who, row: Row, amount: number) =>
  (await authorizer.ask?.(question(name, who, row, amount)))?.allowed;

const LEAD = { roles: ["support", "lead"] };
const DK = { country: "DK" };
const SE = { country: "SE" };
describe("submit agrees with the number that is stated", () => {
  it.each<[string, Who, Row | undefined, Row, string, number]>([
    ["at_most", {}, undefined, {}, "<=", 1000],
    ["under", {}, undefined, {}, "<", 1000],
    ["turned", {}, undefined, {}, "<=", 1000],
    ["tightest", {}, undefined, {}, "<", 500],
    [
      "own_number",
      { attributes: { refund_limit: 50 } },
      undefined,
      {},
      "<=",
      50,
    ],
    [
      "own_number",
      { attributes: { refund_limit: 4999.99 } },
      undefined,
      {},
      "<=",
      4999.99,
    ],
    [
      "two_numbers",
      { attributes: { refund_limit: 5000 } },
      undefined,
      {},
      "<=",
      1000,
    ],
    ["per_role", {}, undefined, {}, "<=", 200],
    ["per_role", LEAD, undefined, {}, "<=", 1000],
    ["lead_free", {}, undefined, {}, "<=", 1000],
    ["per_door", {}, undefined, {}, "<=", 1000],
    ["per_door", { via: "assistant" }, undefined, {}, "<=", 200],
    ["per_row", {}, DK, DK, "<=", 1000],
    ["per_row", {}, SE, SE, "<=", 200],
    ["of_row", {}, { total: 240.5 }, { total: 240.5 }, "<=", 240.5],
    ["markets", { attributes: { markets: ["DK"] } }, DK, DK, "<=", 1000],
    ["markets", { attributes: { markets: ["DK"] } }, undefined, DK, "<=", 1000],
  ])("%s for %j on %j", async (name, who, row, real, op, value) => {
    const answer = await limits(name, who, row);
    expect(answer).toMatchObject({ allowed: true, more_rules: false });
    expect(answer.limits).toContainEqual({
      subject: "fields.amount",
      op,
      value,
      unit: "EUR",
    });
    expect(answer.fields[0]).toMatchObject({
      per_press: { op, value },
      tighter: "per_press",
      left: null,
    });
    // A cent below, exactly at it and a cent above.
    expect(await submit(name, who, real, value - 0.01)).toBe(true);
    expect(await submit(name, who, real, value)).toBe(op === "<=");
    expect(await submit(name, who, real, value + 0.01)).toBe(false);
  });

  it("at a least as well as at a most", async () => {
    const { limits: stated } = await limits("least");
    expect(stated).toHaveLength(2);
    expect(stated).toContainEqual({
      subject: "fields.amount",
      op: ">=",
      value: 10,
      unit: "EUR",
    });
    expect(await submit("least", {}, {}, 10)).toBe(true);
    expect(await submit("least", {}, {}, 9.99)).toBe(false);
  });

  it("in a list, which each person has of their own", async () => {
    for (const [markets, inside, outside] of [
      [["DK", "SE"], "SE", "NO"],
      [["NO"], "NO", "DK"],
    ] as const) {
      const who = { attributes: { markets: [...markets] } };
      const { limits: stated } = await limits("markets", who);
      const listed = stated.find(({ subject }) => subject === "row.country");
      expect([listed?.value].flat()).toEqual(markets);
      expect(await submit("markets", who, { country: inside }, 1)).toBe(true);
      expect(await submit("markets", who, { country: outside }, 1)).toBe(false);
    }
  });
});

describe("no number is stated", () => {
  it.each<[string, Who]>([
    ["per_row", {}],
    ["of_row", {}],
    ["function", {}],
    ["denied_above", {}],
  ])("%s, where the rule cannot be read exactly", async (name, who) => {
    const answer = await limits(name, who);
    expect(answer).toMatchObject({ allowed: true, more_rules: true });
    expect(
      answer.limits.filter(({ subject }) => subject === "fields.amount"),
    ).toEqual([]);
    expect(answer.fields).toEqual([]);
    expect(answer.text).toMatch(/[Mm]ore rules apply/u);
  });

  it.each(["own_number", "two_numbers", "markets", "lacking"])(
    "%s, to somebody without the value it needs",
    async (name) => {
      const answer = await limits(name);
      // Denied, or more rules: Cerbos may say either, and never a free hand.
      expect(answer.allowed && !answer.more_rules).toBe(false);
      expect(JSON.stringify(answer)).not.toContain("1000");
      expect(await submit(name, {}, DK, 1)).toBe(false);
    },
  );

  it("where no value could pass", async () => {
    for (const [name, row] of [
      ["never", undefined],
      ["markets", DK],
    ] as const)
      expect(
        await limits(name, { attributes: { markets: ["SE"] } }, row),
      ).toMatchObject({
        allowed: false,
        limits: [],
        text: row
          ? "You may not use Refund on this row."
          : "You cannot run Refund.",
      });
    expect(await limits("at_most", { roles: [] })).toMatchObject({
      allowed: false,
    });
  });

  it("where every value passes, and it is not called unlimited", async () => {
    const answer = await limits("lead_free", LEAD);
    expect(answer).toMatchObject({
      allowed: true,
      limits: [],
      more_rules: false,
      text: "You may run Refund.",
    });
    expect(await submit("lead_free", LEAD, {}, 1e12)).toBe(true);
  });
});

describe("a running total", () => {
  type Totals = NonNullable<CatalogAction["totals"]>;
  const refunded = { sum: "amount", per: "person", within: "1d" } as const;
  const times = { count: true, per: "everyone", within: "7d" } as const;
  const counting = (
    name: string,
    totals: Totals = name === "count" ? { times } : { refunded },
    field: Partial<CatalogAction["fields"][number]> = {},
  ): CatalogAction => ({
    ...action(name),
    decide_on: {
      ...(JSON.stringify(POLICIES[name]).includes(AMOUNT) && {
        fields: ["amount"],
      }),
      ...(name === "sum_or" && { row: ["orders.country"] }),
      totals: Object.keys(totals),
    },
    totals,
    fields: [
      {
        name: "amount",
        type: "number",
        unit: "EUR",
        min: 0,
        required: true,
        ...field,
      },
    ],
  });
  const asked = (
    of: CatalogAction,
    { roles = ["support"], attributes = {} }: Who,
    row: Row,
    amount?: number,
    totals?: Record<string, number>,
  ) =>
    submitQuestion(
      of,
      of.policy ?? "",
      "update",
      { id: "u1", kind: "person", roles, attributes },
      { email: null, via: "browser", asked_via: "browser" },
      amount === undefined ? {} : { amount },
      row,
      totals,
    );
  const reading = (of: CatalogAction, who: Who = {}, row?: Row) =>
    limitsOf(authorizer, of, asked(of, who, row ?? {}), {
      rowKnown: row !== undefined,
      rowMissing: false,
    });

  it.each<[string, Who, string, string, number]>([
    ["sum", {}, "refunded", "<=", 5000],
    ["sum_under", {}, "refunded", "<", 5000],
    ["sum_own", { attributes: { daily: 99.5 } }, "refunded", "<=", 99.5],
    ["sum_per_role", {}, "refunded", "<=", 500],
    ["sum_per_role", LEAD, "refunded", "<=", 5000],
    ["count", {}, "times", "<=", 3],
  ])("%s for %j is held at its cap", async (name, who, total, op, value) => {
    const of = counting(name);
    const { allowed, more, limits: stated } = await reading(of, who);
    expect({ allowed, more }).toEqual({ allowed: true, more: false });
    expect(stated).toContainEqual({ subject: `totals.${total}`, op, value });
    const at = async (sum: number) =>
      (await authorizer.ask?.(asked(of, who, {}, 1, { [total]: sum })))
        ?.allowed;
    expect(await at(value - 0.01)).toBe(true);
    expect(await at(value)).toBe(op === "<=");
    expect(await at(value + 0.01)).toBe(false);
  });

  it("states none without the person's number, in an or or in a function", async () => {
    for (const name of ["sum_own", "sum_or", "sum_function"]) {
      const { allowed, more, limits: stated } = await reading(counting(name));
      expect(allowed && !more).toBe(false);
      expect(stated).toEqual([]);
    }
    // With the row in hand the `or` is settled one way or the other.
    expect((await reading(counting("sum_or"), {}, SE)).limits).toHaveLength(2);
    expect((await reading(counting("sum_or"), {}, DK)).limits).toEqual([
      { subject: "fields.amount", op: "<=", value: 1000 },
    ]);
  });

  it.each<[string, (sum: unknown) => boolean]>([
    ["a no at the cap", () => false],
    ["a yes past the cap", () => true],
  ])("states nothing on %s", async (_, answers) => {
    const of = counting("sum_under");
    const by: Authorizer = {
      ...authorizer,
      ask: ({ resource }) =>
        Promise.resolve({
          allowed: answers((resource.attr.totals as Row).refunded),
          outputs: [],
        }),
    };
    expect(
      await limitsOf(by, of, asked(of, {}, {}), {
        rowKnown: false,
        rowMissing: false,
      }),
    ).toEqual({ allowed: true, limits: [], more: true });
  });

  const shown = (
    of: CatalogAction,
    stated: Parameters<typeof limitsAnswer>[1]["limits"],
    left: Record<string, number>,
  ) =>
    limitsAnswer(
      of,
      { allowed: true, limits: stated, more: false },
      null,
      false,
      new Map(Object.entries(left)),
    );
  const amount = { subject: "fields.amount", op: "<=" as const, value: 1000 };
  const sum = { subject: "totals.refunded", op: "<=" as const, value: 5000 };
  const count = { subject: "totals.times", op: "<=" as const, value: 3 };

  it.each([
    [4200, "per_press"],
    [1000, "per_press"],
    [999.99, "left"],
  ])("says which is the lower with %d left: %s", (left, tighter) => {
    const answer = shown(counting("sum"), [amount, sum], { refunded: left });
    expect(answer).toMatchObject({ allowed: true, presses_left: null });
    expect(answer.limits).toContainEqual({ ...sum, unit: "EUR" });
    expect(answer.fields).toEqual([
      {
        name: "amount",
        unit: "EUR",
        unit_column: null,
        per_press: { op: "<=", value: 1000 },
        left: {
          total: "refunded",
          op: "<=",
          value: left,
          within: "1d",
          per: "person",
        },
        tighter,
      },
    ]);
    expect(answer.text).toBe(
      `Amount at most 1,000 EUR; ${left.toLocaleString("en")} of 5,000 EUR left in 1 day.`,
    );
  });

  it("holds one press to the field's own most beside what is left", () => {
    const answer = shown(counting("sum", undefined, { max: 500 }), [sum], {
      refunded: 800,
    });
    expect(answer.fields[0]).toMatchObject({
      per_press: { op: "<=", value: 500 },
      tighter: "per_press",
    });
  });

  it.each<[string, PlainLimit, boolean]>([
    ["in", { ...amount, op: "in", value: [50, 100] }, true],
    ["==", { ...amount, op: "==", value: 100 }, false],
  ])(
    "holds one press to the largest value of %s that is left, not the field's most",
    (_, own, listed) => {
      const of = counting("sum", undefined, { max: 1000 });
      expect(shown(of, [own, sum], { refunded: 800 }).fields[0]).toMatchObject({
        per_press: { op: "<=", value: 100 },
        tighter: "per_press",
      });
      // 100 is more than is left: of a list the next one down, and else no press.
      const less = shown(of, [own, sum], { refunded: 60 });
      expect(less.allowed).toBe(listed);
      expect(less.fields[0]).toMatchObject(
        listed
          ? { per_press: { op: "<=", value: 50 }, tighter: "per_press" }
          : { per_press: { op: "<=", value: 100 }, tighter: "left" },
      );
    },
  );

  it.each<["<" | "<=", number, number]>([
    ["<=", 100, 100],
    ["<", 100, 50],
    ["<=", 50, 50],
  ])("takes a listed value that is left itself: %s %d", (op, left, most) => {
    const own: PlainLimit = { ...amount, op: "in", value: [50, 100] };
    const answer = shown(counting("sum"), [own, { ...sum, op }], {
      refunded: left,
    });
    expect(answer.allowed).toBe(true);
    expect(answer.fields[0]?.per_press).toEqual({ op: "<=", value: most });
  });

  it("takes the least of several totals of one field", () => {
    const week = { ...refunded, within: "7d" };
    const answer = shown(
      counting("sum", { refunded, week }),
      [sum, { ...sum, subject: "totals.week" }],
      { refunded: 900, week: 20 },
    );
    expect(answer.fields[0]?.left).toMatchObject({ total: "week", value: 20 });
    expect(answer.fields[0]?.tighter).toBe("left");
  });

  it.each<[string, number, "<" | "<=", number, boolean]>([
    ["a field that may be 0, at the cap", 0, "<=", 0, true],
    ["a field that may be 0, under the cap", 0, "<", 0, false],
    ["a field above 0", 1, "<=", 0, false],
    ["a field above what is left", 1, "<=", 0.5, false],
    ["a limit that was lowered", 0, "<=", -5, false],
  ])("may take a press with %s", (_, min, op, left, allowed) => {
    const answer = shown(
      counting("sum", undefined, { min }),
      [{ ...sum, op }],
      {
        refunded: left,
      },
    );
    expect(answer.allowed).toBe(allowed);
    expect(answer.fields[0]?.left?.value).toBe(Math.max(0, left));
    if (!allowed)
      expect(answer.text).toMatch(
        /^You cannot run Refund: (nothing left of 5,000 EUR|0\.5 of 5,000 EUR left) in 1 day\.$/u,
      );
  });

  it("does not call a record's hiding impossible for a sum that is full", () => {
    const of = {
      ...counting("sum", undefined, { min: 1 }),
      target: { records: "adjustment" },
    };
    expect(shown(of, [sum], { refunded: 0 }).allowed).toBe(true);
    expect(shown(of, [sum], { refunded: -1 }).allowed).toBe(false);
    // Hiding gives no amount, which this policy reads.
    expect(shown(of, [amount, sum], { refunded: 0 }).allowed).toBe(false);
  });

  it.each<["<" | "<=", number, number]>([
    ["<=", 2, 2],
    ["<=", 1.5, 1],
    ["<", 2, 1],
    ["<", 1.5, 1],
    ["<=", 0, 0],
    ["<=", -4, 0],
  ])("leaves whole presses: %s with %d left is %d", (op, left, whole) => {
    const answer = shown(counting("count"), [{ ...count, op }], {
      times: left,
    });
    expect(answer).toMatchObject({
      presses_left: whole,
      allowed: whole > 0,
      fields: [],
    });
    // Of 3, and of the 2 that stay under 3.
    const most = op === "<" ? 2 : 3;
    expect(answer.text).toBe(
      whole === 0
        ? `You cannot run Refund: nothing left of everyone's ${String(most)} times in 7 days.`
        : `${String(whole)} of everyone's ${String(most)} times left in 7 days.`,
    );
  });

  it("says no number of presses where another count is not known", () => {
    const both = { times, mine: { ...times, per: "person" } } as const;
    const of = counting("count", both);
    const presses = (
      more: boolean,
      limits: PlainLimit[],
      left: Record<string, number>,
    ) =>
      limitsAnswer(
        of,
        { allowed: true, limits, more },
        null,
        false,
        new Map(Object.entries(left)),
      ).presses_left;
    const mine = { ...count, subject: "totals.mine" };
    expect(presses(true, [mine], { mine: 2 })).toBeNull();
    // No rule reads the other, so it limits nothing.
    expect(presses(false, [mine], { mine: 2 })).toBe(2);
    // The other limits, and what is left of it is not told.
    expect(presses(false, [mine, count], { mine: 2 })).toBeNull();
    expect(presses(true, [mine, count], { mine: 2, times: 1 })).toBe(1);
    expect(presses(true, [mine], { mine: 0 })).toBe(0);
  });

  it("leaves no press where the answer is no, and names only what is used up", () => {
    const of = counting("sum", { refunded, times }, { min: 1 });
    const answer = shown(of, [sum, count], { refunded: 0, times: 2 });
    expect(answer).toMatchObject({
      allowed: false,
      presses_left: 0,
      text: "You cannot run Refund: nothing left of 5,000 EUR in 1 day.",
    });
    expect(
      limitsAnswer(of, { allowed: false, limits: [], more: false }, null, true),
    ).toMatchObject({
      presses_left: 0,
      text: "You may not use Refund on this row.",
    });
  });

  it("asks for everyone's total only where it may be told", () => {
    const of = counting("sum", { refunded, times });
    const stated = { allowed: true, limits: [sum, count], more: false };
    expect([...capsOf(of, stated, null, true).keys()]).toEqual([
      "refunded",
      "times",
    ]);
    expect([...capsOf(of, stated, null, false).keys()]).toEqual(["refunded"]);
  });

  it("has no number where the row says the unit and none was named", () => {
    const of = counting("sum", undefined, { unit: { column: "currency" } });
    const stated = { allowed: true, limits: [sum], more: false };
    expect(capsOf(of, stated, null, true)).toEqual(new Map());
    expect(capsOf(of, stated, { amount: "DKK" }, true)).toEqual(
      new Map([["refunded", { most: 5000, unit: "DKK" }]]),
    );
    const answer = shown(of, [sum], {});
    expect(answer.limits).toEqual([{ ...sum, value: null, unit: null }]);
    expect(answer.fields).toEqual([
      {
        name: "amount",
        unit: null,
        unit_column: "currency",
        per_press: null,
        left: null,
        tighter: null,
      },
    ]);
    expect(answer.text).toBe("A limit in 1 day, in the currency of the row.");
  });
});

describe("the field's own bounds", () => {
  const held = (name: string, own: { min?: number; max?: number }) => {
    const bounded: CatalogAction = {
      ...action(name),
      fields: [{ name: "amount", type: "number", unit: "EUR", ...own }],
    };
    return limitsOf(authorizer, bounded, question(name, {}, {}), {
      rowKnown: false,
      rowMissing: false,
    });
  };
  const subject = "fields.amount";
  it("hold the number that is stated, and leave nothing where none fits", async () => {
    expect(await held("at_most", { min: 1, max: 500 })).toEqual({
      allowed: true,
      limits: [{ subject, op: "<=", value: 500 }],
      more: false,
    });
    expect(await held("at_most", { min: 1001 })).toMatchObject({
      allowed: false,
    });
  });
  it("hold a list and a fixed value, beside the policy's own bound", async () => {
    expect(await held("listed", {})).toMatchObject({
      limits: [{ subject, op: "in", value: [50, 100] }],
    });
    expect(await held("listed", { max: 60 })).toMatchObject({
      limits: [{ subject, op: "in", value: [50] }],
    });
    expect(await held("exactly", {})).toMatchObject({
      limits: [{ subject, op: "==", value: 1000 }],
    });
    expect(await held("exactly", { max: 500 })).toMatchObject({
      allowed: false,
      limits: [],
    });
  });
});

describe("an action on a record", () => {
  const shown = (name: string, target: CatalogAction["target"]) => {
    const of = { ...action(name), target };
    return limitsOf(
      authorizer,
      of,
      submitQuestion(
        of,
        name,
        "records" in target ? "create" : "update",
        { id: "u1", kind: "person", roles: ["support"], attributes: {} },
        { email: null, via: "browser", asked_via: "browser" },
        {},
        {},
      ),
      { rowKnown: false, rowMissing: false },
    );
  };
  it("gets no number, and no refusal, from a policy that asks what it does", async () => {
    for (const name of ["by_kind", "update_only"])
      expect(await shown(name, { records: "adjustment" })).toEqual({
        allowed: true,
        limits: [],
        more: true,
      });
    // One on a connection always does the same.
    expect(
      await shown("by_kind", { connection: "shop", operation: "refund" }),
    ).toMatchObject({ limits: [{ op: "<=", value: 200 }], more: false });
  });
  it("gets the number of a policy that does not", async () => {
    expect(await shown("at_most", { records: "adjustment" })).toMatchObject({
      limits: [{ op: "<=", value: 1000 }],
      more: false,
    });
  });
});

describe("a reading that Cerbos does not confirm states nothing", () => {
  const over = (answers: (amount: unknown) => boolean): Authorizer => ({
    ...authorizer,
    ask: ({ resource }) =>
      Promise.resolve({
        allowed: answers((resource.attr.fields as Row).amount),
        outputs: [],
      }),
  });
  it.each<[string, string, Who, (amount: unknown) => boolean]>([
    ["a no at the number", "at_most", {}, () => false],
    ["a yes past the number", "at_most", {}, () => true],
    ["a no where all should pass", "lead_free", LEAD, () => false],
  ])("%s", async (_, name, who, answers) => {
    expect(
      await limitsOf(over(answers), action(name), question(name, who, {}), {
        rowKnown: false,
        rowMissing: false,
      }),
    ).toEqual({ allowed: true, limits: [], more: true });
  });
});

describe("the answer in words", () => {
  const said = (
    unit: CatalogAction["fields"][number]["unit"],
    units: Record<string, string> | null,
  ) =>
    limitsAnswer(
      {
        ...action("at_most"),
        fields: [{ name: "amount", type: "number", unit }],
      },
      {
        allowed: true,
        more: true,
        limits: [
          { subject: "fields.amount", op: "<", value: 1234.5 },
          { subject: "row.country", op: "in", value: "ABCDEFG".split("") },
        ],
      },
      units,
      false,
    );
  const LIST = "country is one of A, B, C, D, E and 2 more; more rules apply";
  it("has the unit beside each number", () => {
    expect(said("EUR", null).text).toBe(`Amount under 1,234.5 EUR; ${LIST}.`);
    expect(said("count", null).text).toBe(
      `Amount under 1,234.5 (count); ${LIST}.`,
    );
    expect(said({ column: "currency" }, { amount: "SEK" }).text).toBe(
      `Amount under 1,234.5 SEK; ${LIST}.`,
    );
  });
  it("has no number where the unit is not known", () => {
    const answer = said({ column: "currency" }, null);
    expect(answer.text).toBe(
      `Amount has a limit in the currency of the row; ${LIST}.`,
    );
    expect(answer.limits[0]).toMatchObject({ value: null, unit: null });
    expect(answer.fields).toEqual([
      {
        name: "amount",
        unit: null,
        unit_column: "currency",
        per_press: null,
        left: null,
        tighter: null,
      },
    ]);
    expect(said(undefined, null).text).toBe(`Amount has a limit; ${LIST}.`);
  });
});
