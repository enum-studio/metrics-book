import { expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { checkAlertFields, maskedAlertFields } from "./alert-field-access.js";
import { ServiceError } from "./service-error.js";

const principal = {
  kind: "person",
  id: "u_alerts",
  roles: ["viewer"],
} as unknown as Principal;
const COUNTRY = "fct_orders_base__orders.shipping_country_code";
const CHANNEL = "fct_orders_base__orders.channel";
const EMAIL = "fct_orders_base__orders.customer_email";

/** A catalog with three dimensions; email carries `pii`, which `viewer` may not unmask. */
function deps(unmask: readonly string[] = []) {
  const nodes = [
    { id: `dimension:${COUNTRY}`, attrs: {} },
    { id: `dimension:${CHANNEL}`, attrs: {} },
    { id: `dimension:${EMAIL}`, attrs: { policy_tags: ["pii"] } },
  ];
  return {
    pool: {
      query: (_sql: string, [, ids]: [string, string[]]) =>
        Promise.resolve({
          rows: nodes.filter((node) => ids.includes(node.id)),
        }),
    } as never,
    authorizer: {
      authorize: (
        _principal: Principal,
        _action: string,
        resources: { id: string }[],
      ) => Promise.resolve(resources.map(({ id }) => unmask.includes(id))),
    } as unknown as Authorizer,
  };
}
const metric = { split_by: [COUNTRY, CHANNEL, EMAIL] };

it("refuses a field the metric cannot be broken down by with its field and a suggestion", async () => {
  const refusal = await checkAlertFields(
    deps(),
    principal,
    "ecommerce",
    { split_by: [COUNTRY] },
    [],
    CHANNEL,
  ).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(ServiceError);
  expect(refusal).toMatchObject({
    status: 400,
    code: "invalid_body",
    field: "by",
    value: CHANNEL,
    suggestion: `Use one of ${COUNTRY}.`,
  });
  await expect(
    checkAlertFields(
      deps(),
      principal,
      "ecommerce",
      metric,
      [{ field: "fct_orders_base__orders.nope", values: ["x"] }],
      null,
    ),
  ).rejects.toMatchObject({ status: 400, field: "filters" });
});

it("hides the metric when a filter or breakdown field is masked for the writer", async () => {
  const cases: [{ field: string; values: string[] }[], string | null][] = [
    [[{ field: EMAIL, values: ["a@example.com"] }], null],
    [[], EMAIL],
  ];
  for (const [filters, by] of cases)
    await expect(
      checkAlertFields(deps(), principal, "ecommerce", metric, filters, by),
    ).rejects.toMatchObject({ status: 404, code: "metric_not_found" });
  await expect(
    checkAlertFields(
      deps(["pii"]),
      principal,
      "ecommerce",
      metric,
      [{ field: EMAIL, values: ["a@example.com"] }],
      CHANNEL,
    ),
  ).resolves.toBeUndefined();
});

it("counts a field missing from the catalog as masked for a reader, unknown for a writer", async () => {
  const { pool, authorizer } = deps();
  const gone = "fct_orders_base__orders.gone";
  expect([
    ...(await maskedAlertFields(
      pool,
      authorizer,
      principal,
      "ecommerce",
      [gone, COUNTRY],
      "masked",
    )),
  ]).toEqual([gone]);
  expect(
    (
      await maskedAlertFields(
        pool,
        authorizer,
        principal,
        "ecommerce",
        [gone],
        "unknown",
      )
    ).size,
  ).toBe(0);
});
