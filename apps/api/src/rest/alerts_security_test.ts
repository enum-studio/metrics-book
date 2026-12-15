import { cerbosUrl } from "../../test/database.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { createAuthorizer } from "../access/authorize.js";
import { person } from "../../test/catalog-fixture.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertFixture, RULE } from "../../test/alerts-fixture.js";
import { BASE, from, migrator, signIn } from "../../test/service-account.js";

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let cookie: string;
beforeAll(async () => {
  fixture = await alertFixture();
  cookie = await signIn(fixture.built, ["viewer"]);
}, 180_000);
afterAll(async () => {
  await fixture.close();
});
const get = (rules: string) =>
  from(fixture.app, `/api/v1/alerts?rules=${encodeURIComponent(rules)}`, {
    headers: { cookie, origin: BASE },
  });

it("requires a credential on the alerts route", async () => {
  const response = await from(fixture.app, "/api/v1/alerts?rules=sales_down");
  expect(response.status).toBe(401);
});
it("answers hidden exactly like unknown and reads no rows", async () => {
  const before = fixture.reads.length;
  const hidden = await get("restricted");
  const unknown = await get("missing");
  expect(hidden.status).toBe(200);
  expect(unknown.status).toBe(200);
  expect(await hidden.json()).toEqual(await unknown.json());
  expect(fixture.reads).toHaveLength(before);
});
it("refuses more than twenty rules with a stable code", async () => {
  const response = await get(
    Array.from({ length: 21 }, (_, index) => `missing_${String(index)}`).join(
      ",",
    ),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "invalid_input",
    field: "rules",
  });
});
it("audits every query in an evaluation before returning numbers", async () => {
  const before = (
    await migrator.query<{ count: string }>(
      "select count(*) from audit_event where action = 'query' and dataset = $1 and status = 'ok'",
      ["ecommerce_sales"],
    )
  ).rows[0]?.count;
  expect((await get("sales_down")).status).toBe(200);
  const after = (
    await migrator.query<{ count: string }>(
      "select count(*) from audit_event where action = 'query' and dataset = $1 and status = 'ok'",
      ["ecommerce_sales"],
    )
  ).rows[0]?.count;
  expect(Number(after) - Number(before)).toBe(2);
});

it("hides a rule when describe is allowed but query is denied", async () => {
  const policy = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: [viewer]
`,
  });
  const denied = fixture.withAuthorizer(createAuthorizer(policy.url));
  const principal = person(["viewer"]);
  try {
    const hidden = await denied.service.evaluate(principal, ["sales_down"]);
    const missing = await denied.service.evaluate(principal, ["missing"]);
    expect(hidden).toEqual([]);
    expect(hidden).toEqual(missing);
    expect(denied.reads).toEqual([]);
    const audit = await migrator.query(
      "select action, decision from audit_event where principal_id = $1 and resource_kind = 'alert_rule' order by id",
      [principal.id],
    );
    expect(audit.rows).toEqual([
      { action: "view", decision: "deny" },
      { action: "view", decision: "deny" },
    ]);
    const queries = await migrator.query(
      "select count(*) from audit_event where principal_id = $1 and action = 'query'",
      [principal.id],
    );
    expect(queries.rows[0]).toEqual({ count: "0" });
  } finally {
    policy.close();
  }
});

it("removes duplicate rule names before enforcing the twenty-rule limit", async () => {
  const response = await get(
    Array.from({ length: 21 }, () => "sales_down").join(","),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    alerts: [{ rule: "sales_down" }],
  });
});
it("keeps visible rules when hidden and unknown rules share the request", async () => {
  const response = await get("restricted,sales_down,missing");
  expect(response.status).toBe(200);
  const result: unknown = await response.json();
  expect(result).toMatchObject({ alerts: [{ rule: "sales_down" }] });
  const visible = await get("sales_down");
  expect(result).toEqual(await visible.json());
});
it("takes the same catalog and Cerbos path for a hidden and an unknown rule", async () => {
  const real = createAuthorizer(cerbosUrl());
  const actions: unknown[] = [];
  const observed = fixture.withAuthorizer({
    hasAdminPermission: real.hasAdminPermission,
    authorize: (...args) => {
      actions.push(args[1]);
      return real.authorize(...args);
    },
  });
  const principal = person(["viewer"]);
  expect(await observed.service.evaluate(principal, ["restricted"])).toEqual(
    [],
  );
  const hiddenActions = actions.splice(0);
  expect(observed.datasetLookups.splice(0)).toEqual(["ecommerce_profit"]);
  expect(await observed.service.evaluate(principal, ["missing"])).toEqual([]);
  expect(actions).toEqual(hiddenActions);
  expect(observed.datasetLookups).toEqual(["__alert_rule_unavailable__"]);
  expect(actions).toEqual(["describe", "query"]);
  expect(observed.reads).toEqual([]);
});
it("refuses an undeclared expected range before a dataset query", async () => {
  const principal = person(["viewer"]);
  const expected = fixture.withAuthorizer(createAuthorizer(cerbosUrl()), [
    { ...RULE, when: { outside: "expected" } },
  ]);
  await expect(
    expected.service.evaluate(principal, [RULE.name]),
  ).rejects.toMatchObject({
    status: 409,
    field: "when.outside",
    value: "expected",
    suggestion: "use above or below with a threshold",
  });
  expect(expected.reads).toEqual([]);
  const queries = await migrator.query(
    "select count(*) from audit_event where principal_id = $1 and action = 'query'",
    [principal.id],
  );
  expect(queries.rows[0]).toEqual({ count: "0" });
});

it("refuses a request whose later or earlier rule lacks its range before any rule reads data", async () => {
  // Rules are checked a few at a time; every one is checked before any reads.
  const unranged = {
    ...RULE,
    name: "sales_outside_range",
    when: { outside: "expected" as const },
  };
  for (const names of [
    [RULE.name, unranged.name],
    [unranged.name, RULE.name],
  ]) {
    const principal = person(["viewer"]);
    const both = fixture.withAuthorizer(createAuthorizer(cerbosUrl()), [
      RULE,
      unranged,
    ]);
    await expect(both.service.evaluate(principal, names)).rejects.toMatchObject(
      { status: 409, field: "when.outside" },
    );
    expect(both.reads).toEqual([]);
    const queries = await migrator.query(
      "select count(*) from audit_event where principal_id = $1 and action = 'query'",
      [principal.id],
    );
    expect(queries.rows[0]).toEqual({ count: "0" });
  }
});

it("evaluates a declared expected range with one audited data read", async () => {
  const principal = person(["viewer"]);
  const bounds = {
    min: "0.00000000000000000001",
    max: "0.00000000000000000002",
  };
  const expected = fixture.withAuthorizer(createAuthorizer(cerbosUrl()), [
    { ...RULE, when: { outside: "expected" }, expected: bounds },
  ]);
  const [answer] = await expected.service.evaluate(principal, [RULE.name]);
  expect(answer?.expected).toEqual(bounds);
  expect(
    answer?.groups.some(
      ({ value, compared, change, triggered }) =>
        value !== null && compared === null && change === null && triggered,
    ),
  ).toBe(true);
  expect(expected.reads).toHaveLength(1);
  const queries = await migrator.query(
    "select count(*) from audit_event where principal_id = $1 and action = 'query' and status = 'ok'",
    [principal.id],
  );
  expect(queries.rows[0]).toEqual({ count: "1" });
});

it("omits a hidden outside rule before its range refusal could expose it", async () => {
  const hidden = fixture.withAuthorizer(createAuthorizer(cerbosUrl()), [
    {
      ...RULE,
      name: "restricted_expected",
      metric: {
        dataset: "ecommerce_profit",
        metric: "total_cost_of_goods_sold_excl_vat",
      },
      when: { outside: "expected" },
    },
  ]);
  expect(
    await hidden.service.evaluate(person(["viewer"]), ["restricted_expected"]),
  ).toEqual([]);
  expect(hidden.reads).toEqual([]);
});

it("refuses an outside rule before querying another visible rule", async () => {
  const expected = fixture.withAuthorizer(createAuthorizer(cerbosUrl()), [
    RULE,
    { ...RULE, name: "expected_sales", when: { outside: "expected" } },
  ]);
  await expect(
    expected.service.evaluate(person(["viewer"]), [
      RULE.name,
      "expected_sales",
    ]),
  ).rejects.toMatchObject({
    status: 409,
    field: "when.outside",
    suggestion: "use above or below with a threshold",
  });
  expect(expected.reads).toEqual([]);
});

it("evaluates a range with the query's access, one audited read and an inclusive far bound", async () => {
  const evaluated = async (when: { above: number; at_most?: number }) => {
    const principal = person(["viewer"]);
    const ranged = fixture.withAuthorizer(createAuthorizer(cerbosUrl()), [
      { ...RULE, when },
    ]);
    const [answer] = await ranged.service.evaluate(principal, [RULE.name]);
    const queries = await migrator.query<{ count: string }>(
      "select count(*) from audit_event where principal_id = $1 and action = 'query' and status = 'ok'",
      [principal.id],
    );
    expect(ranged.reads).toHaveLength(1);
    expect(queries.rows[0]).toEqual({ count: "1" });
    return answer?.groups.find(({ value }) => value !== null);
  };
  const whole = await evaluated({ above: -1 });
  // The next whole number at or above the value, and one past it.
  const top = Math.ceil(Number(whole?.value));
  expect(whole?.triggered).toBe(true);
  expect((await evaluated({ above: -1, at_most: top }))?.triggered).toBe(true);
  expect((await evaluated({ above: top, at_most: top + 1 }))?.triggered).toBe(
    false,
  );
  expect((await evaluated({ above: -2, at_most: -1 }))?.triggered).toBe(false);
});
