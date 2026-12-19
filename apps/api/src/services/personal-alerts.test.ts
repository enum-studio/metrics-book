import type pg from "pg";
import { expect, it, vi } from "vitest";
import { person } from "../../test/catalog-fixture.js";
import { createPersonalAlerts, personalAlertInput } from "./personal-alerts.js";

vi.mock("./alert-source.js", () => ({
  authorizedAlertSource: () => Promise.resolve(true),
}));

// The database refuses a condition its constraint cannot hold. The caller sent
// that condition, so the answer is a 400 refusal, not a 503.
it("answers a condition the database refuses with a 400, not unavailable", async () => {
  const refused = Object.assign(new Error("check"), {
    code: "23514",
    constraint: "personal_alert_rule_condition",
  });
  const client = {
    query: (sql: string) =>
      sql.startsWith("insert") ? Promise.reject(refused) : Promise.resolve({}),
    release: () => undefined,
  };
  const service = createPersonalAlerts({
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    audit: { record: () => Promise.resolve() },
    catalog: {
      getMetric: () => Promise.resolve({ values: { date: "orders.day" } }),
    } as never,
    gitSha: "test",
    datasets: {} as never,
    authorizer: {} as never,
    available: ["inbox"],
    weekStarts: "monday",
  });
  await expect(
    service.create(
      { ...person([]), via: "browser", client_id: null },
      "request",
      {
        label: "Band",
        metric: "shop.orders",
        when: { above: 50, at_most: 100 },
        grain: "day",
        severity: "warning",
      },
    ),
  ).rejects.toMatchObject({ status: 400, code: "invalid_body" });
});

it("takes a limit on messages from 1 to 100 a day, week or month, or none", () => {
  const input = (max_messages: unknown) =>
    personalAlertInput.safeParse({
      label: "Band",
      metric: "shop.orders",
      when: { above: 50 },
      grain: "day",
      max_messages,
    });
  for (const limit of [
    undefined,
    null,
    { count: 1, per: "day" },
    { count: 100, per: "month" },
  ])
    expect(input(limit).data?.max_messages).toEqual(limit);
  for (const limit of [
    { count: 0, per: "week" },
    { count: 101, per: "week" },
    { count: 1.5, per: "week" },
    { count: "3", per: "week" },
    { count: 3, per: "hour" },
    { count: 3 },
    { count: 3, per: "week", channel: "email" },
    3,
  ])
    expect(input(limit).error?.issues[0]?.path[0]).toBe("max_messages");
});

it("refuses outside: expected on a personal alert without suggesting it", () => {
  const result = personalAlertInput.safeParse({
    label: "Band",
    metric: "shop.orders",
    when: { outside: "expected" },
    grain: "day",
  });
  expect(result.success).toBe(false);
  expect(result.error?.issues[0]?.message).not.toContain("outside");
});
