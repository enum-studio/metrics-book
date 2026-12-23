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
import type { AuditEvent } from "../audit/audit-log.js";
import { appTokenVerifier } from "../auth/app-token.js";
import { publishedKeys, statedPerson } from "../auth/authenticate.js";
import {
  appReadLimiter,
  createAppReads,
  type AppReadLimits,
} from "../services/app-reads.js";
import { createApps, servedApps } from "../services/apps.js";
import { maskingKey, tagPolicy } from "../services/masking.js";
import { createPageRead, type PageReadLine } from "../services/page-read.js";
import { createPageService } from "../services/pages.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createQueryService } from "../services/query.js";
import { createRateLimiter } from "../services/rate-limit.js";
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
const GROSS = { dataset: DATASET, metric: "total_gross_sales_excl_vat" };
const METRIC_NODE = `metric:${DATASET}.${GROSS.metric}`;
const TAGGED = `dbt_column:${CUSTOMER}`;
const DIMENSION = `dimension:${CUSTOMER}`;
const COUNTRY: RowRule = {
  field: `${ORDERS}.shipping_country_code`,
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
let fixture: Awaited<ReturnType<typeof alertFixture>>;
let key: string;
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
  made.built = build([account.declared], {}, logger, {
    pages,
    apps: createApps({
      ...shared,
      pool,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 60 }),
      sign: (statement) => running().auth.api.signAppToken({ body: statement }),
    }),
    appReads: createAppReads({
      ...shared,
      catalog: fixture.catalog,
      datasets: fixture.datasets,
      queries,
      pages,
      brand: DEFAULT_NUMBER_BRAND,
      verify: (token, of) =>
        appTokenVerifier(new URL(BASE), publishedKeys(running().auth))(
          token,
          of,
        ),
      person: (id) => statedPerson(pool, id),
      limiter: appReadLimiter(pool, perMinute),
      limits,
      now: () => NOW,
    }),
  });
  return made.built;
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
  account = await withApiKeys({
    roles: ["viewer"],
    attributes: { markets: MARKETS },
  });
  ({ key } = await account.make());
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
    [`dataset:${DATASET}`],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
     values ($1, 'metric', 'semantic', $2, '{"format":"[$€]#,##0.00"}'::jsonb, $3, array[$3])
     on conflict (id) do nothing`,
    [METRIC_NODE, GROSS.metric, DATASET],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array[$2])`,
    [TAGGED, DATASET],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dimension', 'semantic', $2, '{}'::jsonb, array[$3])`,
    [DIMENSION, CUSTOMER, DATASET],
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
  buyer = await signedIn(["viewer"], { markets: MARKETS });
  reader = await signedIn(["viewer", "pii_reader"], { markets: MARKETS });
  outsider = await signedIn(["no_permissions"], {});
}, 240_000);

afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [TAGGED, DIMENSION, METRIC_NODE],
  ]);
  await fixture.close();
});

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
    }),
    catalog: fixture.catalog,
    queries,
    datasets: fixture.datasets,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    now: () => NOW,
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
  });

  it("masks a tagged column unless the read lists the tag, and then asks the person's own right", async () => {
    const hashed = /^h_[0-9a-f]{16}$/u;
    const values = (answer: Answer) =>
      answer.rows.map((row) => String(row[CUSTOMER]?.value));
    for (const [person, name, masked] of [
      [buyer, "customers", true],
      [reader, "customers", true],
      [buyer, "named", true],
      [reader, "named", false],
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
      ["channels", { aql: "explore {}" }, 400, "invalid_body"],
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
    const other = await withApiKeys({ roles: ["viewer"] });
    const made = await other.make();
    expect(
      await refused(
        await post("channels", { authorization: `Bearer ${made.key}` }),
      ),
    ).not.toEqual([200, undefined]);
  });

  it("counts a person's reads of an app, and refuses past the limit", async () => {
    const two = served(undefined, 2);
    const person = await signedIn(["viewer"], { markets: MARKETS });
    for (let each = 0; each < 2; each += 1)
      await answered(await post("total", inBrowser(person), {}, two));
    const over = await post("total", inBrowser(person), {}, two);
    expect(over.headers.get("retry-after")).not.toBeNull();
    expect(await refused(over)).toEqual([429, "rate_limited"]);
  });
});
