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
    limiter: { reserve: () => Promise.resolve({ allowed: true }) },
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

it("answers nobody when one address belongs to two people, and names none in the record", async () => {
  const record = vi.fn(() => Promise.resolve());
  const service = createPersonalAlerts({
    pool: {
      query: () =>
        Promise.resolve({
          rows: [
            { id: "one", name: "Mia Holm" },
            { id: "two", name: "Mia Holm" },
          ],
        }),
    } as unknown as pg.Pool,
    audit: { record },
    catalog: {} as never,
    gitSha: "test",
    datasets: {} as never,
    authorizer: {} as never,
    limiter: { reserve: () => Promise.resolve({ allowed: true }) },
    available: ["inbox"],
    weekStarts: "monday",
  });
  const found = await service.findRecipient(
    { ...person([]), via: "browser", client_id: null },
    "request",
    { email: "mia@example.com" },
  );
  expect(found.people).toEqual([]);
  expect(record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      action: "find_alert_recipient",
      resource: { kind: "personal_alert", id: "nobody" },
      decision: "allow",
    }),
  );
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

const ALERT = "7ca1354f-579a-4a72-9802-a2747c12a4c2";
/** A database that answers alert_rule_reset as `answer` says, and keeps each call. */
function resetting(answer: (since: string) => unknown) {
  const calls: { sql: string; values?: unknown[] }[] = [];
  const recorded: object[] = [];
  const client = {
    query: (sql: string, values?: unknown[]) => {
      calls.push({ sql, ...(values && { values }) });
      if (sql.startsWith("select revision,grain"))
        return Promise.resolve({
          rows: [{ revision: ALERT, grain: "week" }],
        });
      if (!sql.startsWith("select alert_rule_reset"))
        return Promise.resolve({ rows: [] });
      const result = answer(String(values?.at(-1)));
      return result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve({ rows: [{ result }] });
    },
    release: () => undefined,
  };
  const service = createPersonalAlerts({
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    audit: {
      record: (event) => {
        recorded.push(event);
        return Promise.resolve();
      },
    },
    catalog: {} as never,
    gitSha: "test",
    datasets: {} as never,
    authorizer: {} as never,
    limiter: { reserve: () => Promise.resolve({ allowed: true }) },
    available: ["inbox"],
    weekStarts: "sunday",
  });
  const me = {
    ...person([]),
    via: "browser" as const,
    client_id: null,
    connection: { kind: "session" as const, id: "mine" },
  };
  return {
    recorded,
    statements: () => calls.map((call) => call.sql.split("(")[0]),
    reset: (dryRun: boolean) => service.reset(me, "request", ALERT, dryRun),
  };
}

it("resets the last complete week of the project's own week, and takes a dry run back", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    // A Saturday: the week that began on Sunday 13 December is not over.
    vi.setSystemTime(new Date("2026-12-19T09:00:00Z"));
    for (const dryRun of [false, true]) {
      const run = resetting((since) => ({ id: ALERT, period: since }));
      expect(await run.reset(dryRun)).toEqual({
        applied: !dryRun,
        reset: !dryRun,
        id: ALERT,
        period: "2026-12-06",
      });
      expect(run.statements().at(-1)).toBe(dryRun ? "rollback" : "commit");
      // The database writes the decision of a real reset with the reset itself.
      expect(run.recorded).toMatchObject(
        dryRun
          ? [{ action: "reset", decision: "allow", reason: "dry_run" }]
          : [],
      );
    }
  } finally {
    vi.useRealTimers();
  }
});

it("says when an alert that was reset recently can be reset again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-19T09:00:00Z"));
    for (const [detail, last, wait] of [
      [
        "2026-12-19T09:06:20.000Z",
        "2026-12-19T08:56:20.000Z",
        "in 7 minutes, from 09:07 UTC.",
      ],
      [
        "2026-12-19T09:00:30.000Z",
        "2026-12-19T08:50:30.000Z",
        "in 1 minute, from 09:01 UTC.",
      ],
    ] as const) {
      const run = resetting(() =>
        Object.assign(new Error("recent"), {
          code: "23514",
          constraint: "alert_reset_recent",
          detail,
        }),
      );
      await expect(run.reset(true)).rejects.toMatchObject({
        status: 409,
        code: "alerts.reset_recently",
        field: "id",
        value: last,
        rule: "An alert can be reset once in 10 minutes",
        suggestion: `Reset it again ${wait}`,
      });
      expect(run.statements().at(-1)).toBe("rollback");
      expect(run.recorded).toMatchObject([
        { decision: "deny", status: "alerts.reset_recently" },
      ]);
    }
  } finally {
    vi.useRealTimers();
  }
});
