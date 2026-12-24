import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { alertFixture, NOW } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { logger } from "../../test/log-sink.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";
import {
  authorizer,
  BASE,
  body,
  build,
  type Built,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import type { PageCatalog, ProjectApp } from "../access/page-catalog.js";
import { assistantOf } from "../access/action-question.js";
import { anonymousPrincipal } from "../access/anonymous.js";
import type { Principal } from "../access/principal.js";
import type { AuditEvent } from "../audit/audit-log.js";
import { appTokenVerifier } from "../auth/app-token.js";
import { publishedKeys, statedPerson } from "../auth/authenticate.js";
import {
  appReadCallLimiter,
  appReadLimiter,
  appServerReadLimiter,
  createAppReads,
  type AppReadLimits,
} from "../services/app-reads.js";
import { createApps, servedApps } from "../services/apps.js";
import { clockDays } from "../services/clock-days.js";
import { maskingKey, tagPolicy } from "../services/masking.js";
import { createPageRead, type PageReadLine } from "../services/page-read.js";
import { createPageService } from "../services/pages.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createQueryService } from "../services/query.js";
import {
  APP_READ_LIMIT,
  APP_SERVER_READ_LIMIT,
  createRateLimiter,
} from "../services/rate-limit.js";
import type { RowJoin, RowRule } from "../services/row-scope.js";
import { DEFAULT_UI } from "../services/ui.js";

// The reads an app declares (docs/specs/2026-12-23-apps-and-their-contracts.md,
// D7 and D18), on real Postgres, Cerbos and anfra, through the route: the
// numbers are the ones the person gets from a table drawn here, masked unless
// the read lists the tag, within limits, and refused for a token alone, an old
// one and another app's. Each call is in audit_event.

const DATASET = "ecommerce_sales";
const ORDERS = "fct_orders_base__orders";
const CHANNEL = `${ORDERS}.channel`;
const CUSTOMER = `${ORDERS}.customer_id`;
// On the ruled table itself: a date in the calendar table has no row proof.
const DATE = `${ORDERS}.order_created_date`;
const COUNTRY_FIELD = `${ORDERS}.shipping_country_code`;
const PROFIT = "ecommerce_profit";
const GROSS = { dataset: DATASET, metric: "total_gross_sales_excl_vat" };
// In the finance dataset, which no row rule scopes here.
const COGS = { dataset: PROFIT, metric: "total_cost_of_goods_sold_excl_vat" };
const METRIC_NODE = `metric:${DATASET}.${GROSS.metric}`;
const TAGGED = `dbt_column:${CUSTOMER}`;
const DIMENSIONS: [string, string[]][] = [
  [CUSTOMER, [DATASET, PROFIT]],
  [CHANNEL, [DATASET, PROFIT]],
  [COUNTRY_FIELD, [DATASET, PROFIT]],
  [DATE, [DATASET]],
];
const COUNTRY: RowRule = {
  field: COUNTRY_FIELD,
  attribute: "markets",
  table: "marts.fct_orders_base__orders",
  column: "shipping_country_code",
};
const JOINS: RowJoin[] = [
  {
    from_table: "marts.fct_orders_base__order_lines",
    from_column: "order_id",
    to_table: "marts.fct_orders_base__orders",
    to_column: "order_id",
  },
];
const MARKETS = ["DK", "SE", "NO", "DE", "GB", "NL"];

let account: Awaited<ReturnType<typeof withApiKeys>>;
let other: Awaited<ReturnType<typeof withApiKeys>>;
let fixture: Awaited<ReturnType<typeof alertFixture>>;
let key: string;
let otherKey: string;
let built: Built;
let purchasing: ProjectApp;
let payroll: ProjectApp;
let pages: PageCatalog;
let queries: ReturnType<typeof createQueryService>;
type Person = { cookie: string; id: string };
let buyer: Person;
let reader: Person;
let outsider: Person;
const events: AuditEvent[] = [];

const read = (
  permission: string,
  over: Partial<NonNullable<ProjectApp["reads"]>[string]>,
) => ({ permission, metrics: [GROSS], ...over });

const app = (name: string, over: Partial<ProjectApp>): ProjectApp => ({
  name,
  label: name === "purchasing" ? "Purchasing" : "Payroll",
  owner: "supply@example.com",
  contract: "trial-1",
  origin: `https://${name}.example.com`,
  permissions: {
    see_orders: { label: "See orders", roles: ["viewer"] },
    see_cost: { label: "See cost", roles: ["finance_viewer"] },
  },
  screens: {
    home: { label: "Home", path: "/", permission: "see_orders" },
  },
  ...over,
});

/** The app's API with these limits; `perMinute` counts in Postgres. */
function served(
  limits: AppReadLimits = { keys: 3, rows: 1000 },
  perMinute = 600,
  /** What the account may send in a minute, for all it reads for. */
  total: number = APP_SERVER_READ_LIMIT.default,
): Built {
  const made: { built?: Built } = {};
  const running = () => {
    if (made.built === undefined) throw new Error("no auth yet");
    return made.built;
  };
  const audit = {
    record: async (event: AuditEvent) => {
      events.push(event);
      await fixture.audit.record(event);
    },
  };
  const shared = { apps: servedApps(pages), authorizer, audit };
  made.built = build([account.declared, other.declared], {}, logger, {
    pages,
    apps: createApps({
      ...shared,
      pool,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 60 }),
      sign: (statement) => running().auth.api.signAppToken({ body: statement }),
    }),
    appReads: createAppReads(
      readsDeps({
        audit,
        verify: (token, of) =>
          appTokenVerifier(new URL(BASE), publishedKeys(running().auth))(
            token,
            of,
          ),
        limiter: appReadLimiter(pool, perMinute),
        calls: appReadCallLimiter(pool, perMinute),
        server: appServerReadLimiter(pool, total),
        limits,
      }),
    ),
  });
  return made.built;
}

type ReadsDeps = Parameters<typeof createAppReads>[0];

function readsDeps(
  over: Pick<
    ReadsDeps,
    "audit" | "verify" | "limiter" | "calls" | "server" | "limits"
  >,
): ReadsDeps {
  return {
    apps: servedApps(pages),
    authorizer,
    catalog: fixture.catalog,
    datasets: fixture.datasets,
    queries,
    pool,
    pages,
    brand: DEFAULT_NUMBER_BRAND,
    person: (id) => statedPerson(pool, id),
    days: clockDays(() => NOW),
    ...over,
  };
}

const signedIn = async (
  roles: string[],
  attributes: Record<string, string[]>,
): Promise<Person> => {
  const cookie = await signIn(built, roles, attributes);
  const me = await body(
    await from(built.app, "/api/v1/me", { headers: { cookie } }),
  );
  return { cookie, id: String(me.id) };
};

beforeAll(async () => {
  fixture = await alertFixture();
  const { engine } = await warmAnfraFixture();
  // One market, where the people who read hold them all.
  account = await withApiKeys({
    roles: ["viewer"],
    attributes: { markets: ["DK"] },
  });
  other = await withApiKeys({ roles: ["viewer"] });
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id=$1",
    [`dataset:${DATASET}`],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
     values ($1, 'metric', 'semantic', $2, $4::jsonb, $3, array[$3])
     on conflict (id) do nothing`,
    [
      METRIC_NODE,
      GROSS.metric,
      DATASET,
      JSON.stringify({
        format: "[$€]#,##0.00",
        values: {
          date: DATE,
          periods: ["28d"],
          period: "28d",
          compare: "none",
          grain: "week",
          breakdowns: {},
          breakdown: "none",
        },
      }),
    ],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, $2::text[])`,
    [TAGGED, [DATASET, PROFIT]],
  );
  // Each dimension a table groups or scopes by is listed, or it takes every
  // tag of its model.
  for (const [field, datasets] of DIMENSIONS)
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', $2, '{}'::jsonb, $3::text[])
       on conflict (id) do nothing`,
      [`dimension:${field}`, field, datasets],
    );
  queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: (name) => (name === DATASET ? [COUNTRY] : []),
      rowJoins: () => JOINS,
    },
    authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("5a".repeat(32)),
    tagPolicies: () =>
      Promise.resolve(
        new Map([
          [
            "pii",
            tagPolicy("pii", "Points to one person.", {
              mask: "sha256",
              aggregates: "count_only",
            }),
          ],
        ]),
      ),
  });
  purchasing = app("purchasing", {
    service_account: account.declared.name,
    reads: {
      channels: read("see_orders", { rows: CHANNEL, filters: [CHANNEL] }),
      total: read("see_orders", {}),
      customers: read("see_orders", { rows: CUSTOMER }),
      named: read("see_orders", { rows: CUSTOMER, unmask: ["pii"] }),
      cost: read("see_cost", {}),
      both: read("see_orders", { rows: CHANNEL, metrics: [GROSS, COGS] }),
      bought: read("see_orders", { rows: CUSTOMER, metrics: [GROSS, COGS] }),
      bought_named: read("see_orders", {
        rows: CUSTOMER,
        metrics: [GROSS, COGS],
        unmask: ["pii"],
      }),
    },
  });
  payroll = app("payroll", {});
  pages = {
    shell: { groups: [], filters: [], exports: [], csv: true },
    pages: [
      {
        path: "sales/channels",
        title: "Channels",
        subtitle: "",
        parent: null,
        subpages: [],
        tab: "Channels",
        kind: "dashboard",
        layout_definition: STANDARD_LAYOUT,
        audience: "everyone",
        parameter: null,
        dimension: null,
        filters: [],
        exports: [],
        csv: true,
        sections: [
          { blocks: [{ table: { rows: CHANNEL, columns: [GROSS] } }] },
        ],
      },
    ],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
    apps: [purchasing, payroll],
  };
  built = served();
  await built.sync();
  ({ key } = await account.make());
  ({ key: otherKey } = await other.make());
  buyer = await signedIn(["viewer"], { markets: MARKETS });
  reader = await signedIn(["viewer", "pii_reader"], { markets: MARKETS });
  outsider = await signedIn(["no_permissions"], {});
}, 240_000);

afterAll(async () => {
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
    [`dataset:${DATASET}`],
  );
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [TAGGED, METRIC_NODE, ...DIMENSIONS.map(([field]) => `dimension:${field}`)],
  ]);
  await fixture.close();
});

/**
 * A limit's window is a minute of the database's clock. Waits, if need be, until
 * `needed` seconds of one are left, so a test counts exactly.
 */
async function wholeWindow(needed = 30) {
  const { rows } = await migrator.query<{ second: number }>(
    "select extract(second from clock_timestamp())::float8 as second",
  );
  const second = rows[0]?.second ?? 0;
  if (second > 60 - needed)
    await new Promise((wait) => setTimeout(wait, (60 - second) * 1000 + 100));
}

/** Forgets what earlier tests counted in a bucket the account shares. */
const uncounted = (bucket: string) =>
  migrator.query("delete from query_rate where principal_id = $1", [bucket]);

const tokenFor = async (person: Person, of = purchasing, target = built) => {
  const answer = await body(
    await from(target.app, `/api/v1/apps/${of.name}/token`, {
      method: "POST",
      headers: {
        cookie: person.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        person: person.id,
        origin: of.origin,
        visit: randomUUID(),
      }),
    }),
  );
  return String(answer.token);
};

const post = (
  name: string,
  headers: Record<string, string>,
  sent: unknown = {},
  target = built,
  of = "purchasing",
) =>
  from(target.app, `/api/v1/apps/${of}/reads/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(sent),
  });

const inBrowser = (person: Person) => ({
  cookie: person.cookie,
  origin: BASE,
});
const forPerson = (token: string) => ({
  authorization: `Bearer ${key}`,
  "metrics-book-person": token,
});

type Answer = {
  for: { kind: string; id: string };
  rows: Record<string, { value: string | null; short: string }>[];
  masked: { name: string; tag: string }[];
  complete: boolean;
  period: { name: string; from: string; to: string } | null;
};
const answered = async (response: Response) => {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as Answer;
};
const refused = async (response: Response) => {
  const answer = await body(response);
  return [response.status, answer.error];
};

/** A warehouse value as the answer's text of it. */
const text = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value);

/** A row as its two values, whatever their order in the answer. */
const pairs = (answer: Answer) =>
  answer.rows
    .map(
      (row) =>
        `${String(row[CHANNEL]?.value)}=${String(row[GROSS.metric]?.value)}`,
    )
    .sort();

/** What a table of a page says to the same person. */
async function drawn(person: Person) {
  const principal = await statedPerson(pool, person.id);
  if (principal === null) throw new Error("no such person");
  const pageRead = createPageRead({
    pages: createPageService({
      pool,
      pages,
      authorizer,
      catalog: fixture.datasets,
      catalogService: fixture.catalog,
      audit: fixture.audit,
      days: clockDays(() => NOW),
    }),
    catalog: fixture.catalog,
    queries,
    datasets: fixture.datasets,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
  });
  const started = await pageRead.start(
    principal,
    "sales/channels",
    {},
    randomUUID(),
  );
  const lines: PageReadLine[] = [];
  await started.run((line) => {
    lines.push(line);
  });
  return lines
    .flatMap((line) =>
      "block" in line && "answer" in line ? line.answer.result.records : [],
    )
    .map(([channel, value]) => `${text(channel)}=${text(value)}`)
    .sort();
}

const metricsOf = (
  headers: Record<string, string>,
  target = built,
  of = "purchasing",
) => from(target.app, `/api/v1/apps/${of}/metrics`, { headers });

const metricsAnswered = async (response: Response) => {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return JSON.parse(text) as { metrics: { dataset: string; name: string }[] };
};

const named = ({ metrics }: { metrics: { dataset: string; name: string }[] }) =>
  metrics.map(({ dataset, name }) => `${dataset}.${name}`);

const COGS_KEY = `${COGS.dataset}.${COGS.metric}`;

describe("the words of an app's metrics", () => {
  const finance = () =>
    signedIn(["viewer", "finance_viewer"], { markets: MARKETS });

  it("names the metrics of the person's reads they may see, and nothing of the others", async () => {
    const person = await finance();
    events.length = 0;
    const answer = await metricsAnswered(await metricsOf(inBrowser(person)));
    // GROSS is on the row ruled dataset, where a drawn block is told nothing
    // of it either.
    expect(answer.metrics).toEqual([
      expect.objectContaining({
        dataset: COGS.dataset,
        name: COGS.metric,
        format: expect.any(String) as string,
      }),
    ]);
    expect(JSON.stringify(answer)).not.toContain(GROSS.metric);
    expect(events).toContainEqual(
      expect.objectContaining({
        action: "read_app",
        decision: "allow",
        status: "ok",
        reason: JSON.stringify({ metrics: true }),
      }),
    );
    // Finance is restricted: a viewer alone is told of neither, and of no
    // reason why.
    expect(await metricsAnswered(await metricsOf(inBrowser(buyer)))).toEqual({
      metrics: [],
    });
  });

  it("names only the metrics of the reads whose permission the person holds", async () => {
    // One who may see both datasets, and lacks the permission of one read.
    const person = await finance();
    const kept = pages;
    pages = {
      ...kept,
      apps: [
        {
          ...purchasing,
          permissions: {
            ...purchasing.permissions,
            see_cost: { label: "See cost", roles: ["admin"] },
          },
          reads: {
            orders: read("see_orders", {}),
            cost: read("see_cost", { metrics: [COGS] }),
          },
        },
        payroll,
      ],
    };
    let split: Built;
    try {
      split = served();
    } finally {
      pages = kept;
    }
    expect(
      await metricsAnswered(await metricsOf(inBrowser(person), split)),
    ).toEqual({ metrics: [] });
    // The same person holds it in the app as declared, and is told.
    expect(
      named(await metricsAnswered(await metricsOf(inBrowser(person)))),
    ).toEqual([COGS_KEY]);
  });

  it("is for a person's own browser session, and refuses an app as a read does", async () => {
    const person = await finance();
    const outside = await signedIn(["sales_viewer"], { markets: MARKETS });
    const token = await tokenFor(person);
    for (const headers of [
      {} as Record<string, string>,
      { authorization: `Bearer ${token}` },
      { "metrics-book-person": token },
    ])
      expect((await metricsOf(headers)).status).toBe(401);
    // The app's own account reads, and is told no words.
    for (const headers of [
      { authorization: `Bearer ${key}` } as Record<string, string>,
      forPerson(token),
      { authorization: `Bearer ${otherKey}` },
      { ...inBrowser(person), "metrics-book-person": token },
    ])
      expect(await refused(await metricsOf(headers))).toEqual([
        403,
        "forbidden",
      ]);
    expect(
      (
        await metricsOf({
          ...inBrowser(person),
          "sec-fetch-site": "same-site",
        })
      ).status,
    ).toBe(403);
    const unopened = [
      () => metricsOf(inBrowser(outsider)),
      () => metricsOf(inBrowser(person), built, "nothing"),
    ];
    for (const ask of unopened)
      expect(await refused(await ask())).toEqual([404, "app_not_found"]);
    await migrator.query(
      "insert into paused(name,paused_by) values('purchasing','operator')",
    );
    try {
      events.length = 0;
      const paused = await metricsOf(inBrowser(person));
      expect(paused.status).toBe(409);
      expect(await body(paused)).toMatchObject({
        error: "apps.paused",
        message: "Purchasing is paused.",
      });
      expect(events.map(({ decision, status }) => [decision, status])).toEqual([
        ["deny", "apps.paused"],
      ]);
      // Who could not open it before is told what they were told then.
      expect(await refused(await metricsOf(inBrowser(outside)))).toEqual([
        404,
        "app_not_found",
      ]);
    } finally {
      await migrator.query("delete from paused where name='purchasing'");
    }
  }, 90_000);
});

describe("a declared read", () => {
  it("answers a page's person, and their app's server, with the table's own numbers", async () => {
    const table = await drawn(buyer);
    expect(table.length).toBeGreaterThan(0);
    const inPage = await answered(await post("channels", inBrowser(buyer)));
    expect(inPage.for).toEqual({ kind: "person", id: buyer.id });
    expect(pairs(inPage)).toEqual(table);
    const atServer = await answered(
      await post("channels", forPerson(await tokenFor(buyer))),
    );
    expect(atServer.for).toEqual({ kind: "person", id: buyer.id });
    expect(pairs(atServer)).toEqual(table);
    const total = await answered(await post("total", inBrowser(buyer)));
    expect(total.rows).toHaveLength(1);
  });

  it("answers the account's key alone with the account's own numbers, and says so", async () => {
    const answer = await answered(
      await post("channels", { authorization: `Bearer ${key}` }),
    );
    expect(answer.for).toEqual({
      kind: "service_account",
      id: account.declared.name,
    });
    // Its own markets scope them, and never the person's of another call.
    expect(pairs(answer)).not.toEqual(await drawn(buyer));
  });

  it("answers the period and the filter asked for", async () => {
    const week = await answered(
      await post("channels", inBrowser(buyer), { period: "last_7_days" }),
    );
    expect(week.period?.name).toBe("last_7_days");
    const all = await answered(await post("channels", inBrowser(buyer)));
    const first = String(all.rows[0]?.[CHANNEL]?.value);
    const one = await answered(
      await post("channels", inBrowser(buyer), {
        filters: { [CHANNEL]: [first] },
      }),
    );
    expect(one.rows.map((row) => row[CHANNEL]?.value)).toEqual([first]);
  });

  it("joins two datasets' metrics on the same rows, as a table does", async () => {
    const finance = await signedIn(["viewer", "finance_viewer"], {
      markets: MARKETS,
    });
    const one = await answered(await post("channels", inBrowser(finance)));
    const both = await answered(await post("both", inBrowser(finance)));
    expect(pairs(both)).toEqual(pairs(one));
    expect(both.rows.some((row) => row[COGS.metric]?.value !== null)).toBe(
      true,
    );
    // Without the right to the second dataset there is no answer to join.
    expect(
      (await post("both", inBrowser(buyer))).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("joins two datasets on a masked key, each number on the row it has in the clear", async () => {
    const person = await signedIn(["viewer", "finance_viewer", "pii_reader"], {
      markets: MARKETS,
    });
    // A week, so both sides fit in one page and join.
    const week = async (name: string) =>
      answered(await post(name, inBrowser(person), { period: "last_7_days" }));
    const clear = await week("bought_named");
    const masked = await week("bought");
    const figures = (answer: Answer) =>
      answer.rows
        .map(
          (row) =>
            `${String(row[GROSS.metric]?.value)}/${String(row[COGS.metric]?.value)}`,
        )
        .sort();
    expect(clear.rows.some((row) => row[COGS.metric]?.value !== null)).toBe(
      true,
    );
    expect(figures(masked)).toEqual(figures(clear));
    const keys = masked.rows.flatMap((row) => {
      const value = row[CUSTOMER]?.value;
      return typeof value === "string" ? [value] : [];
    });
    expect(keys.length).toBeGreaterThan(0);
    for (const value of keys) expect(value).toMatch(/^h_[0-9a-f]{16}$/u);
    expect(masked.masked).toEqual([
      expect.objectContaining({ name: CUSTOMER, tag: "pii" }),
    ]);
    expect(clear.masked).toEqual([]);
  });

  it("masks a tagged column unless the read lists the tag, and then asks the person's own right", async () => {
    const hashed = /^h_[0-9a-f]{16}$/u;
    // Some orders have no customer, and an empty value has nothing to mask.
    const values = (answer: Answer) =>
      answer.rows.flatMap((row) => {
        const value = row[CUSTOMER]?.value;
        return typeof value === "string" ? [value] : [];
      });
    for (const [person, name, masked] of [
      [buyer, "customers", true],
      [reader, "customers", true],
      [buyer, "named", true],
      [reader, "named", false],
      // Masked again after an answer in the clear was cached.
      [reader, "customers", true],
    ] as const) {
      const answer = await answered(await post(name, inBrowser(person)));
      expect(values(answer).length).toBeGreaterThan(0);
      for (const value of values(answer))
        expect(hashed.test(value), `${name}: ${value}`).toBe(masked);
      expect(answer.masked.map(({ tag }) => tag)).toEqual(
        masked ? ["pii"] : [],
      );
    }
    // A masked column is no key: the rows that come back would tell its value.
    const [status] = await refused(
      await post("customers", inBrowser(reader), { keys: ["c_1"] }),
    );
    expect(status).toBeGreaterThanOrEqual(400);
    await answered(await post("named", inBrowser(reader), { keys: ["c_1"] }));
  });

  it("records who the numbers are for, the app, the read and the account", async () => {
    events.length = 0;
    await answered(await post("channels", forPerson(await tokenFor(buyer))));
    const rows = events.filter(({ action }) => action === "read_app");
    expect(rows.map(({ status }) => status)).toEqual(["decided", "ok"]);
    for (const row of rows) {
      expect(row.principal.id).toBe(buyer.id);
      expect(row.resource).toEqual({ kind: "app", id: "purchasing" });
      expect(JSON.parse(row.reason ?? "{}")).toEqual({
        read: "channels",
        account: account.declared.name,
      });
    }
  });

  it("takes only the declared read, filter and keys, within their limits", async () => {
    const cases: [string, unknown, number, string][] = [
      ["margin", {}, 404, "app_read_not_found"],
      ["toString", {}, 404, "app_read_not_found"],
      ["channels", { aql: "explore {}" }, 400, "invalid_input"],
      ["channels", { filters: { [CUSTOMER]: ["c_1"] } }, 400, "invalid_body"],
      ["channels", { keys: ["a", "b", "c", "d"] }, 400, "invalid_body"],
      ["total", { keys: ["a"] }, 400, "invalid_body"],
    ];
    for (const [name, sent, status, error] of cases)
      expect(
        await refused(await post(name, inBrowser(buyer), sent)),
        `${name} ${JSON.stringify(sent)}`,
      ).toEqual([status, error]);
    const one = await answered(
      await post("channels", inBrowser(buyer), { keys: ["web"] }),
    );
    expect(one.rows.length).toBeLessThanOrEqual(1);
    const cut = await answered(
      await post(
        "channels",
        inBrowser(buyer),
        {},
        served({ keys: 3, rows: 1 }),
      ),
    );
    expect(cut.rows).toHaveLength(1);
    expect(cut.complete).toBe(false);
  });

  it("refuses a read whose permission the person lacks, and an app they may not open", async () => {
    expect(await refused(await post("cost", inBrowser(buyer)))).toEqual([
      403,
      "forbidden",
    ]);
    expect(await refused(await post("channels", inBrowser(outsider)))).toEqual([
      404,
      "app_not_found",
    ]);
    expect(
      await refused(
        await post("channels", inBrowser(buyer), {}, built, "nothing"),
      ),
    ).toEqual([404, "app_not_found"]);
  });

  it("is refused for a token alone, an old token, another app's token and a token beside a session", async () => {
    const token = await tokenFor(buyer);
    const alone = await post("channels", {
      authorization: `Bearer ${token}`,
    });
    expect(alone.status).toBe(401);
    expect(
      (await post("channels", { "metrics-book-person": token })).status,
    ).toBe(401);
    for (const other of [
      await tokenFor(buyer, payroll),
      "not.a.token",
      `${token.slice(0, -4)}AAAA`,
    ])
      expect(await refused(await post("channels", forPerson(other)))).toEqual([
        403,
        "app_token_refused",
      ]);
    expect(
      await refused(
        await post("channels", {
          ...inBrowser(buyer),
          "metrics-book-person": token,
        }),
      ),
    ).toEqual([403, "forbidden"]);
    await answered(await post("channels", forPerson(token)));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 120_000);
      expect(await refused(await post("channels", forPerson(token)))).toEqual([
        403,
        "app_token_refused",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is for the app's own account alone", async () => {
    const credential = { authorization: `Bearer ${otherKey}` };
    for (const headers of [
      credential,
      { ...credential, "metrics-book-person": await tokenFor(buyer) },
    ])
      expect(await refused(await post("channels", headers))).toEqual([
        404,
        "app_not_found",
      ]);
  });

  it("is refused for a person banned since the token was made", async () => {
    const person = await signedIn(["viewer"], { markets: MARKETS });
    const token = await tokenFor(person);
    await migrator.query(
      `update "user" set banned = true, ban_reason = 'Test suspension' where id = $1`,
      [person.id],
    );
    expect(await refused(await post("channels", forPerson(token)))).toEqual([
      404,
      "app_not_found",
    ]);
  });

  it("asks a person's roles again on every read, so a role taken away since the token was made reads nothing", async () => {
    const person = await signedIn(["viewer", "finance_viewer"], {
      markets: MARKETS,
    });
    const headers = forPerson(await tokenFor(person));
    await answered(await post("cost", headers));
    await migrator.query(
      "update access_assignment set roles='{viewer}' where accepted_user_id=$1",
      [person.id],
    );
    expect(await refused(await post("cost", headers))).toEqual([
      403,
      "forbidden",
    ]);
  });

  it("refuses a page of another origin, an assistant, the command line, view-as and a demo visitor", async () => {
    expect(
      (
        await post("channels", {
          ...inBrowser(buyer),
          "sec-fetch-site": "same-site",
        })
      ).status,
    ).toBe(403);
    const stated = await statedPerson(pool, buyer.id);
    if (stated === null) throw new Error("no such person");
    // Their own browser has the page open: the person, not an assistant of theirs.
    expect(assistantOf(stated, new Set())).toBeNull();
    const session: Principal = {
      ...stated,
      via: "browser",
      connection: { kind: "session", id: "s1" },
    };
    const oauth = {
      kind: "oauth" as const,
      id: "client",
      sessionId: "s1",
      issuedAt: 0,
      expiresAt: 1,
    };
    const callers: Principal[] = [
      { ...session, via: "mcp", connection: oauth },
      { ...session, via: "api", connection: oauth },
      {
        ...session,
        impersonation: {
          id: "i1",
          actor_person_id: "admin",
          actor_session_id: "s2",
          expires_at: "2026-12-23T12:00:00Z",
        },
      },
      anonymousPrincipal({ version: 1, roles: ["viewer"] }, "browser"),
    ];
    const unlimited = {
      take: () => Promise.resolve({ allowed: true as const }),
    };
    const service = createAppReads(
      readsDeps({
        audit: { record: () => Promise.resolve() },
        verify: () => Promise.resolve(null),
        limiter: unlimited,
        calls: unlimited,
        server: unlimited,
        limits: { keys: 3, rows: 1000 },
      }),
    );
    for (const caller of callers) {
      await expect(
        service.read(caller, randomUUID(), "purchasing", "channels", {}),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });
      await expect(
        service.metrics(caller, randomUUID(), "purchasing"),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    }
  });

  it("counts refused calls too, and records a minute's first refusal once", async () => {
    const tight = served(undefined, 1);
    const person = await signedIn(["viewer"], { markets: MARKETS });
    events.length = 0;
    await wholeWindow();
    const statuses: number[] = [];
    for (let each = 0; each < 13; each += 1)
      statuses.push(
        (await post("channels", inBrowser(person), {}, tight, "nothing"))
          .status,
      );
    expect(statuses).toEqual([
      ...Array<number>(10).fill(404),
      ...Array<number>(3).fill(429),
    ]);
    expect(
      events.filter(({ status }) => status === "rate_limited"),
    ).toHaveLength(1);
  }, 90_000);

  it("counts an app's server for each person it reads for, and says whose was refused", async () => {
    const tight = served(undefined, 1);
    const first = await signedIn(["viewer"], { markets: MARKETS });
    const second = await signedIn(["viewer"], { markets: MARKETS });
    await wholeWindow();
    const headers = forPerson(await tokenFor(first));
    events.length = 0;
    const statuses: number[] = [];
    for (let each = 0; each < 11; each += 1)
      statuses.push((await post("margin", headers, {}, tight)).status);
    expect(statuses).toEqual([...Array<number>(10).fill(404), 429]);
    const [limited] = events.filter(({ status }) => status === "rate_limited");
    expect(limited?.principal.id).toBe(account.declared.name);
    expect(JSON.parse(limited?.reason ?? "{}")).toMatchObject({
      person: first.id,
    });
    expect(
      await refused(
        await post("margin", forPerson(await tokenFor(second)), {}, tight),
      ),
    ).toEqual([404, "app_read_not_found"]);
  }, 90_000);

  it("counts bad tokens together, however they differ", async () => {
    const tight = served(undefined, 1);
    await wholeWindow();
    await uncounted(`app_read_call:${account.declared.name}:refused`);
    const statuses: number[] = [];
    for (let each = 0; each < 11; each += 1)
      statuses.push(
        (
          await post(
            "channels",
            forPerson(`not.a.token.${String(each)}`),
            {},
            tight,
          )
        ).status,
      );
    expect(statuses).toEqual([...Array<number>(10).fill(403), 429]);
  }, 90_000);

  it("stops one person's loop at their own limit, and still reads for another, as shipped", async () => {
    const shipped = served(undefined, APP_READ_LIMIT.default);
    const looping = await signedIn(["viewer"], { markets: MARKETS });
    const waiting = await signedIn(["viewer"], { markets: MARKETS });
    // Room for the loop, inside the tokens' minute.
    await wholeWindow(55);
    const headers = forPerson(await tokenFor(looping));
    const other = forPerson(await tokenFor(waiting));
    await uncounted(`app_server_read:${account.declared.name}`);
    // Far past the 120 a key has elsewhere, to a person's 300 calls.
    for (let each = 0; each < APP_READ_LIMIT.default * 10; each += 1)
      expect((await post("nothing", headers, {}, shipped)).status).toBe(404);
    expect((await post("nothing", headers, {}, shipped)).status).toBe(429);
    await answered(await post("channels", other, {}, shipped));
  }, 150_000);

  it("takes nothing from the account's total for a person past their own limit", async () => {
    // A person has 10 calls, the account 15.
    const small = served(undefined, 1, 15);
    const looping = await signedIn(["viewer"], { markets: MARKETS });
    const waiting = await signedIn(["viewer"], { markets: MARKETS });
    await wholeWindow();
    const headers = forPerson(await tokenFor(looping));
    const other = forPerson(await tokenFor(waiting));
    await uncounted(`app_server_read:${account.declared.name}`);
    const statuses: number[] = [];
    for (let each = 0; each < 20; each += 1)
      statuses.push((await post("nothing", headers, {}, small)).status);
    expect(statuses).toEqual([
      ...Array<number>(10).fill(404),
      ...Array<number>(10).fill(429),
    ]);
    // Had the loop's refused calls been counted first, the total would be spent.
    await answered(await post("channels", other, {}, small));
  }, 90_000);

  it("holds one account's reads to a total, with a key or a key pair", async () => {
    const small = served(undefined, 600, 2);
    await wholeWindow();
    await uncounted(`app_server_read:${account.declared.name}`);
    const credential = { authorization: `Bearer ${key}` };
    expect((await post("nothing", credential, {}, small)).status).toBe(404);
    expect((await post("nothing", credential, {}, small)).status).toBe(404);
    expect((await post("nothing", credential, {}, small)).status).toBe(429);
    // The key's other requests have their own count.
    const elsewhere = await from(small.app, "/api/v1/me", {
      headers: credential,
    });
    expect([401, 429]).not.toContain(elsewhere.status);
    // A key pair's account is counted in the same total.
    const service = createAppReads(
      readsDeps({
        audit: { record: () => Promise.resolve() },
        verify: () => Promise.resolve(null),
        limiter: appReadLimiter(pool, 600),
        calls: appReadCallLimiter(pool, 600),
        server: appServerReadLimiter(pool, 2),
        limits: { keys: 3, rows: 1000 },
      }),
    );
    const paired: Principal = {
      kind: "service_account",
      id: account.declared.name,
      roles: ["viewer"],
      attributes: {},
      via: "api",
      client_id: `sa:${account.declared.name}`,
      connection: { kind: "key_pair" },
    } as Principal;
    await expect(
      service.read(paired, randomUUID(), "purchasing", "nothing", {}),
    ).rejects.toMatchObject({ status: 429, code: "rate_limited" });
  }, 90_000);

  it("counts a person's reads of an app, and refuses past the limit", async () => {
    const two = served(undefined, 2);
    const person = await signedIn(["viewer"], { markets: MARKETS });
    const send = () => post("total", inBrowser(person), {}, two);
    await wholeWindow();
    await answered(await send());
    await answered(await send());
    const over = await send();
    expect(over.headers.get("retry-after")).not.toBeNull();
    expect(await refused(over)).toEqual([429, "rate_limited"]);
  }, 90_000);
});

it("answers nobody for a paused app: its page, its server or its server for a person", async () => {
  const person = await signedIn(["viewer"], { markets: MARKETS });
  const outside = await signedIn(["sales_viewer"], { markets: MARKETS });
  const token = await tokenFor(person);
  const ways = [
    inBrowser(person),
    { authorization: `Bearer ${key}` },
    forPerson(token),
  ];
  for (const headers of ways) await answered(await post("total", headers));
  await migrator.query(
    "insert into paused(name,paused_by) values('purchasing','operator')",
  );
  try {
    events.length = 0;
    for (const headers of ways) {
      const response = await post("total", headers);
      expect(response.status).toBe(409);
      // Also in a person's browser: the web app hands it on to the app's own page.
      expect(await body(response)).toMatchObject({
        error: "apps.paused",
        message: "Purchasing is paused.",
      });
    }
    // Refused before a number is asked for, and on record.
    expect(events.map(({ decision, status }) => [decision, status])).toEqual(
      ways.map(() => ["deny", "apps.paused"]),
    );
    // Who could not read before is told what they were told then.
    for (const headers of [
      inBrowser(outside),
      { authorization: `Bearer ${otherKey}` },
    ])
      expect(await refused(await post("total", headers))).toEqual([
        404,
        "app_not_found",
      ]);
  } finally {
    await migrator.query("delete from paused where name='purchasing'");
  }
}, 90_000);
