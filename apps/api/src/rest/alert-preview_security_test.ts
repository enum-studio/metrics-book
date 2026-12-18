import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { roleUrl } from "../../test/database.js";
import {
  approve,
  declareApp,
  json,
  redeem,
  signIn as personSignIn,
} from "../../test/mcp-harness.js";
import {
  API,
  authorizer,
  BASE,
  body,
  build,
  declaration,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  createAlertPreview,
  PREVIEW_PERIODS,
  previewCost,
  type AlertPreviewInput,
} from "../services/alert-preview.js";
import { alertPeriod } from "../services/alerts-arithmetic.js";
import { openReservedRead } from "../services/query.js";
import {
  ALERT_PREVIEW_MULTIPLE,
  ALERT_PREVIEW_RATE_LIMIT,
  alertPreviewLimit,
  createRateLimiter,
  QUERY_RATE_LIMIT,
} from "../services/rate-limit.js";
import { DEFAULT_UI } from "../services/ui.js";

// POST /api/v1/alerts/preview on the real app, credential checks and audit:
// it refuses without a credential, a cookie from another site, an impersonated
// session and a declared app's token, which reads only. A draft, personal or
// team preview needs a person signed in as themselves, so a service account
// is refused those, and may preview a project rule as GET /alerts lets it read
// one. A preview reserves its whole cost before it reads, and one that does
// not fit is refused whole with a 429 that says why, having read nothing. Only
// a browser session draws on the alert_preview allowance, which follows the
// query limit; every other caller pays its own query bucket.

const RULE = "preview_route_total";
const account = declaration({
  credential_kinds: ["api_key"],
  roles: ["viewer"],
});
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const limiter = createRateLimiter(pool);

const reached: string[] = [];
const evaluated: {
  principal: Principal;
  periods: number;
  requestId?: string;
  asOf?: Date;
}[] = [];
const reserved: number[] = [];
const NOW = new Date("2026-12-09T12:00:00Z");
const refuse = (what: string) => () => {
  reached.push(what);
  return Promise.reject(new Error(`${what} is not reached`));
};
const declared = {
  name: RULE,
  metric: { dataset: "ecommerce_sales", metric: "total_net_sales_excl_vat" },
  when: { above: 0 },
  grain: "week",
  severity: "warning",
  notify: [],
};
const alertPreview = createAlertPreview({
  ui: DEFAULT_UI,
  baseUrl: new URL(BASE),
  alerts: {
    projectRule: (name: string) => (name === RULE ? declared : undefined),
    // Only a named period asks for the source of a project rule; nothing else
    // here may reach it.
    authorizeSource: (_principal: Principal, rule: unknown) =>
      rule === declared
        ? Promise.resolve({} as never)
        : refuse("authorizeSource")(),
    // Weeks start on Monday; "now" is fixed so the latest complete week is
    // the one starting 2026-11-30.
    periodAt: (grain: "day" | "week" | "month", asOf = NOW) =>
      alertPeriod(grain, "monday", asOf),
    evaluatePeriods: (
      principal: Principal,
      _rule: unknown,
      periods: number,
      _signal?: AbortSignal,
      asOf?: Date,
      read?: { requestId: string },
    ) => {
      evaluated.push({
        principal,
        periods,
        ...(read && { requestId: read.requestId }),
        ...(asOf && { asOf }),
      });
      return Promise.resolve(
        Array.from({ length: periods }, (_, index) => ({
          rule: RULE,
          metric: declared.metric,
          when: declared.when,
          severity: declared.severity,
          format: null,
          period: {
            start: `2026-11-${String(index + 1).padStart(2, "0")}`,
            end: `2026-11-${String(index + 2).padStart(2, "0")}`,
          },
          groups: [
            {
              by: {},
              value: "5",
              compared: null,
              change: null,
              triggered: true,
            },
          ],
          rowScoped: false,
        })),
      );
    },
  } as unknown as Parameters<typeof createAlertPreview>[0]["alerts"],
  personal: { list: refuse("personal.list") },
  teams: { list: refuse("teams.list") },
  catalog: { getMetric: refuse("catalog.getMetric") },
  fields: { pool, authorizer },
  audit,
  reserve: (principal, cost) => {
    reserved.push(cost.tokens);
    return openReservedRead(limiter, principal, cost, {
      queryDataset: refuse("queryDataset"),
    });
  },
});
const built = build([account], {}, undefined, { alertPreview });
let apiKey: string;

beforeAll(async () => {
  await built.sync();
  const admin = await signIn(built, ["admin"]);
  const made = await from(
    built.app,
    `/api/v1/admin/service-accounts/${account.name}/api-keys`,
    {
      method: "POST",
      headers: {
        cookie: admin,
        origin: BASE,
        "content-type": "application/json",
      },
      body: "{}",
    },
  );
  expect(made.status).toBe(201);
  apiKey = z.string().parse((await body(made)).key);
}, 120_000);
afterAll(async () => {
  await migrator.query(
    "delete from query_rate where principal_id=$1 and bucket in ('alert_preview','query')",
    [account.name],
  );
  await auditPool.end();
});

const DRAFT = {
  draft: {
    metric: "ecommerce_sales.total_net_sales_excl_vat",
    when: { above: 100 },
    grain: "week",
    severity: "warning",
  },
};
const asks = {
  draft: DRAFT,
  personal: { personal: randomUUID() },
  team: { team: randomUUID() },
};
const preview = (headers: Record<string, string>, payload: unknown) =>
  from(built.app, "/api/v1/alerts/preview", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const mark = () => ({
  reached: reached.length,
  evaluated: evaluated.length,
  reserved: reserved.length,
});
function nothingRead(before: ReturnType<typeof mark>) {
  expect(reached).toHaveLength(before.reached);
  expect(evaluated).toHaveLength(before.evaluated);
  expect(reserved).toHaveLength(before.reserved);
}

it("refuses a request without a credential", async () => {
  const before = mark();
  for (const payload of [{ rule: RULE }, DRAFT])
    expect((await preview({}, payload)).status).toBe(401);
  nothingRead(before);
});

it("refuses a session cookie sent from another site", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const before = mark();
  for (const headers of [
    { cookie, origin: "https://attacker.example" } as Record<string, string>,
    { cookie, origin: BASE, "sec-fetch-site": "cross-site" },
  ])
    expect((await preview(headers, { rule: RULE })).status).toBe(403);
  nothingRead(before);
});

it("refuses an impersonated session every kind of preview", async () => {
  const admin = await signIn(built, ["admin"]);
  const targetCookie = await signIn(built, ["viewer"]);
  const target = await built.auth.api.getSession({
    headers: new Headers({ cookie: targetCookie }),
  });
  if (!target) throw new Error("Missing target");
  const started = await from(built.app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: {
      cookie: admin,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: target.user.id }),
  });
  expect(started.status).toBe(200);
  const cookie = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  const before = mark();
  for (const payload of Object.values(asks))
    expect(
      (await preview({ cookie, origin: BASE }, payload)).status,
      JSON.stringify(payload),
    ).toBe(403);
  nothingRead(before);
});

it("refuses a declared app's token, which only reads", async () => {
  const app = await declareApp({
    scopes: ["profile", "offline_access", "metrics:read"],
  });
  built.access.apps.set(app.name, app);
  const person = (await personSignIn(["viewer"])).cookie;
  const { code, verifier } = await approve(
    app.client,
    person,
    "metrics:read offline_access",
    API,
  );
  const exchanged = await redeem(app.client, code, verifier, API);
  expect(exchanged.status).toBe(200);
  const token = String((await json(exchanged)).access_token);
  const before = mark();
  for (const payload of [{ rule: RULE }, ...Object.values(asks)])
    expect(
      (await preview(bearer(token), payload)).status,
      JSON.stringify(payload),
    ).toBe(403);
  nothingRead(before);
});

it("refuses a service account a draft, personal or team preview", async () => {
  const before = mark();
  for (const [kind, payload] of Object.entries(asks)) {
    const response = await preview(bearer(apiKey), payload);
    expect(response.status, kind).toBe(403);
    expect(await body(response), kind).toMatchObject({
      error: "forbidden",
      field: "principal",
      value: "service_account",
    });
  }
  nothingRead(before);
});

it("lets a service account preview a project rule, its reads filed under the request", async () => {
  const before = mark();
  const response = await preview(bearer(apiKey), { rule: RULE, periods: 3 });
  expect(response.status).toBe(200);
  expect(await body(response)).toMatchObject({
    rule: { kind: "project", name: RULE },
    fired_periods: 3,
  });
  // A named rule reserves the most its periods can cost, two a period, so
  // the reservation tells nothing of the rule.
  expect(reserved.slice(before.reserved)).toEqual([6]);
  const [run] = evaluated.slice(before.evaluated);
  expect(run?.principal).toMatchObject({
    kind: "service_account",
    id: account.name,
  });
  const { rows } = await migrator.query<{ decision: string }>(
    "select decision from audit_event where request_id=$1 and resource_kind='alert_preview'",
    [run?.requestId],
  );
  expect(rows).toEqual([{ decision: "allow" }]);
});

it("reads a named period as of its end, and refuses one off the grain or not complete", async () => {
  const before = mark();
  const response = await preview(bearer(apiKey), {
    rule: RULE,
    periods: 2,
    period: "2026-11-23",
  });
  expect(response.status).toBe(200);
  const [run] = evaluated.slice(before.evaluated);
  // The week from Monday 23 November ends on Monday 30 November.
  expect(run?.asOf?.toISOString()).toBe("2026-11-30T00:00:00.000Z");
  expect(run?.principal).toMatchObject({ id: account.name });
  const refusals = [
    // A Wednesday is not the first day of a week.
    { period: "2026-11-25", rule: /first day of a week/u, use: "2026-11-23" },
    // The week from 7 December is not over on 9 December.
    { period: "2026-12-07", rule: /complete/u, use: "2026-11-30" },
  ];
  for (const { period, rule, use } of refusals) {
    const reads = evaluated.length;
    const refused = await preview(bearer(apiKey), {
      rule: RULE,
      periods: 2,
      period,
    });
    expect(refused.status, period).toBe(400);
    const answer = await body(refused);
    expect(answer, period).toMatchObject({
      error: "alerts.invalid_period",
      field: "period",
      value: period,
      suggestion: `Use ${use}.`,
    });
    expect(String(answer.rule)).toMatch(rule);
    // Refused before any period is read.
    expect(evaluated).toHaveLength(reads);
  }
  expect(
    (await preview(bearer(apiKey), { rule: RULE, period: "2026-13-01" }))
      .status,
  ).toBe(400);
});

it("holds about 15 change rules at the most periods in a minute", () => {
  const most = previewCost({ change: "-10%" }, PREVIEW_PERIODS.max);
  expect(most).toBe(24);
  expect(ALERT_PREVIEW_RATE_LIMIT.limit).toBeGreaterThanOrEqual(15 * most);
});

it("refuses a preview whose whole cost does not fit, before it reads and without spending", async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 15_000)
    await new Promise((resolve) => setTimeout(resolve, left + 1000));
  const ask = () => preview(bearer(apiKey), { rule: RULE, periods: 12 });
  expect((await ask()).status).toBe(200);
  // A service account is no browser session: it pays its own query bucket.
  const counted = async (bucket: string) =>
    (
      await migrator.query<{ count: number }>(
        "select count from query_rate where principal_kind='service_account' and principal_id=$1 and bucket=$2 order by window_start desc limit 1",
        [account.name, bucket],
      )
    ).rows[0]?.count;
  expect(await counted("alert_preview")).toBeUndefined();
  await migrator.query(
    "update query_rate set count=$2 where principal_kind='service_account' and principal_id=$1 and bucket='query' and window_start=(select max(window_start) from query_rate where principal_id=$1 and bucket='query')",
    [account.name, QUERY_RATE_LIMIT.limit - 4],
  );
  const before = mark();
  const refused = await ask();
  expect(refused.status).toBe(429);
  expect(await body(refused)).toMatchObject({
    error: "rate_limited",
    field: "periods",
    // A named rule reserves its most, two queries a period.
    value: previewCost({ change: "-10%" }, 12),
  });
  expect(evaluated).toHaveLength(before.evaluated);
  expect(await counted("query")).toBe(QUERY_RATE_LIMIT.limit - 4);
  expect(
    (await preview(bearer(apiKey), { rule: RULE, periods: 2 })).status,
  ).toBe(200);
  expect(await counted("query")).toBe(QUERY_RATE_LIMIT.limit);
  expect(await counted("alert_preview")).toBeUndefined();
});

it("lowers the preview allowance with the query limit, within its bounds", async () => {
  expect(ALERT_PREVIEW_RATE_LIMIT).toEqual({
    limit: QUERY_RATE_LIMIT.limit * ALERT_PREVIEW_MULTIPLE.default,
    windowSeconds: QUERY_RATE_LIMIT.windowSeconds,
  });
  for (const multiple of [0, 17, 1.5])
    expect(() => alertPreviewLimit(QUERY_RATE_LIMIT, multiple)).toThrow(
      /from 1 to 16/u,
    );
  const lowered = createRateLimiter(pool, { limit: 10, windowSeconds: 60 });
  const person: Principal = {
    kind: "person",
    id: `preview-lowered-${randomUUID()}`,
    client_id: null,
    via: "browser",
    roles: ["viewer"],
    attributes: {},
    connection: { kind: "session", id: randomUUID() },
  };
  const reserve = (
    principal: Principal,
    bucket: "alert_preview",
    cost: number,
  ) => {
    if (!lowered.reserve) throw new Error("Missing reserve");
    return lowered.reserve(principal, bucket, cost);
  };
  // 10 queries a minute give previews 80, not the default limit's 480.
  expect(
    await reserve(
      person,
      "alert_preview",
      10 * ALERT_PREVIEW_MULTIPLE.default + 1,
    ),
  ).toMatchObject({ allowed: false });
  expect(
    await reserve(person, "alert_preview", 10 * ALERT_PREVIEW_MULTIPLE.default),
  ).toEqual({ allowed: true });
  await migrator.query("delete from query_rate where principal_id=$1", [
    person.id,
  ]);
});

it("does no list, catalog or Cerbos work for a preview it refuses for its cost", async () => {
  const work: string[] = [];
  const noted = (what: string) => () => {
    work.push(what);
    return Promise.reject(new Error(`${what} is not reached`));
  };
  const cerbos = new Proxy(
    {},
    {
      get: (_target, key) =>
        typeof key === "string" ? noted(`authorizer.${key}`) : undefined,
    },
  ) as typeof authorizer;
  // One query a minute: no preview fits, so each is refused at its reservation.
  const empty = createRateLimiter(
    pool,
    { limit: 1, windowSeconds: 60 },
    { alertPreviewMultiple: 1 },
  );
  const refusing = createAlertPreview({
    ui: DEFAULT_UI,
    baseUrl: new URL(BASE),
    alerts: {
      projectRule: (name: string) => (name === RULE ? declared : undefined),
      authorizeSource: noted("authorizeSource"),
      evaluatePeriods: noted("evaluatePeriods"),
    } as unknown as Parameters<typeof createAlertPreview>[0]["alerts"],
    personal: { list: noted("personal.list") },
    teams: { list: noted("teams.list") },
    catalog: { getMetric: noted("catalog.getMetric") },
    fields: { pool, authorizer: cerbos },
    audit,
    reserve: (principal, cost) =>
      openReservedRead(empty, principal, cost, {
        queryDataset: noted("queryDataset"),
      }),
  });
  const person: Principal = {
    kind: "person",
    id: `preview-refused-${randomUUID()}`,
    client_id: null,
    via: "browser",
    roles: ["viewer"],
    attributes: {},
    connection: { kind: "session", id: randomUUID() },
  };
  const refused = async (input: unknown) => {
    const error: unknown = await refusing
      .preview(person, randomUUID(), input as AlertPreviewInput)
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(error, JSON.stringify(input)).toMatchObject({
      status: 429,
      code: "rate_limited",
    });
    return (error as { value?: unknown }).value;
  };
  expect(await refused({ ...DRAFT, periods: 6 })).toBe(6);
  // A named rule, there or not, reserves the same most: the refusal tells
  // nothing of which rules exist or what they check.
  for (const input of [
    { personal: randomUUID(), periods: 6 },
    { team: randomUUID(), periods: 6 },
    { rule: RULE, periods: 6 },
    { rule: "no_such_rule", periods: 6 },
  ])
    expect(await refused(input)).toBe(12);
  expect(work).toEqual([]);
  await migrator.query("delete from query_rate where principal_id=$1", [
    person.id,
  ]);
});
