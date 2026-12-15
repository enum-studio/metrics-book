import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  act,
  auth,
  freshAddress,
  json,
  migrator,
  pool,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import {
  createResourceUsage,
  createUsageVisibility,
} from "./resource-usage.js";
import { createSearchService, normalizeMiss } from "./search.js";
import { VISIBLE } from "./lineage.js";
import { createUsageReport, USAGE_REPORT_STATEMENTS } from "./usage-report.js";

const tag = randomUUID().replaceAll("-", "").slice(0, 10);
const OPEN = `ds_open_${tag}`;
const HIDDEN = `ds_hidden_${tag}`;
const SEEN = `${OPEN}.seen_${tag}`;
const SECRET = `${HIDDEN}.secret_${tag}`;
const CHURN = `${OPEN}.churn_${tag}`;
const UNREAD = `${OPEN}.unread_${tag}`;
const REPORT = `usage_${tag}/open.html`;
const HIDDEN_REPORT = `usage_${tag}/hidden.html`;
const PEOPLE = ["alice", "bob", "carol", "dave", "erin", "frank"].map(
  (name) => `person-${name}-${tag}`,
);
const GROWTH = `growth_${tag}`;
const SMALL = `small_${tag}`;
/** An access role with an old home: no team, whatever the rollup stored. */
const OLD = `old_${tag}`;

const authorizer: Authorizer = {
  hasAdminPermission: () => Promise.resolve(true),
  authorize: (_principal: Principal, _action, resources: AccessResource[]) =>
    Promise.resolve(
      resources.map(
        (resource) =>
          resource.id !== HIDDEN && resource.id !== `report:${HIDDEN_REPORT}`,
      ),
    ),
};
const catalog = {
  names: () => [OPEN, HIDDEN],
  attributes: () => Promise.resolve({}),
};
const reports = {
  names: () => [REPORT, HIDDEN_REPORT],
  attributes: () => Promise.resolve({}),
};
const pages = {
  pages: [],
  shell: { groups: [] },
} as unknown as Pick<PageCatalog, "pages" | "shell">;
const recorded: { action: string; resource: { kind: string; id: string } }[] =
  [];
const audit = {
  record: (event: (typeof recorded)[number]) => {
    recorded.push(event);
    return Promise.resolve();
  },
} as unknown as AuditLog;
const visibility = createUsageVisibility({
  pool,
  authorizer,
  catalog,
  reports,
  pages,
});
const app = createApp({
  pool,
  gitSha: "usage".padEnd(40, "0"),
  engineHealth: () => Promise.resolve({ ok: true }),
  logger,
  auth,
  resourceUsage: createResourceUsage({
    pool,
    visibility,
    audit,
    teams: [GROWTH, SMALL],
  }),
  usageReport: createUsageReport({
    pool,
    act,
    audit,
    visibility,
    teams: [GROWTH, SMALL],
  }),
});

async function seedRead(
  key: string,
  who: string,
  kind: "person" | "agent",
  team: string | null,
  door = "web",
  resource = "metric",
) {
  await migrator.query(
    `insert into usage_read (day, resource_kind, resource_key, principal_kind, principal_id, door, team, reads)
     values ((now() at time zone 'UTC')::date - 1, $1, $2, $3, $4, $5, $6, 2)`,
    [resource, key, kind, who, door, team],
  );
}
async function seedDay(
  key: string,
  back: number,
  door: string,
  reads: number,
  resource = "metric",
) {
  await migrator.query(
    `insert into usage_day (day, resource_kind, resource_key, door, people, agents, reads)
     values ((now() at time zone 'UTC')::date - $5::int, $1, $2, $3, 1, 0, $4)`,
    [resource, key, door, reads, back],
  );
}

let seeded: Promise<void> | undefined;
function seed() {
  seeded ??= (async () => {
    for (const [id, dataset, name, label] of [
      [SEEN, OPEN, `seen_${tag}`, "Seen revenue"],
      [CHURN, OPEN, `churn_${tag}`, "Customer churn rate"],
      [UNREAD, OPEN, `unread_${tag}`, "Never read"],
      [SECRET, HIDDEN, `secret_${tag}`, "Hidden margin"],
    ] as const)
      await migrator.query(
        `insert into catalog_node (id, kind, layer, name, label, dataset, datasets)
         values ($1, 'metric', 'semantic', $2, $3, $4, array[$4])`,
        [`metric:${id}`, name, label, dataset],
      );
    await migrator.query(
      "insert into catalog_sync (git_sha, status, finished_at) values ($1, 'passed', now())",
      ["usage".padEnd(40, "0")],
    );
    await migrator.query(
      "insert into team_home (role, heading, updated_by) values ($1, $2, 'test'), ($3, $4, 'test')",
      [GROWTH, "Growth team", OLD, "Old lens"],
    );
    for (const who of PEOPLE.slice(0, 3))
      await seedRead(REPORT, who, "person", OLD, "report", "report");
    // One of them read it through another door without a team: still one person.
    await seedRead(REPORT, PEOPLE[0] ?? "", "person", null, "web", "report");
    // SEEN: three growth readers, two small-team readers and one without a team.
    for (const who of PEOPLE.slice(0, 3))
      await seedRead(SEEN, who, "person", GROWTH);
    for (const who of PEOPLE.slice(3, 5))
      await seedRead(SEEN, who, "person", SMALL);
    await seedRead(SEEN, PEOPLE[5] ?? "", "person", null);
    await seedRead(SEEN, `mcp:${PEOPLE[0] ?? ""}`, "agent", GROWTH, "mcp");
    await seedRead(SEEN, `sa-bot-${tag}`, "agent", null, "api");
    await seedDay(SEEN, 1, "web", 12);
    await seedDay(SEEN, 1, "mcp", 3);
    await seedDay(SEEN, 20, "api", 1);
    await seedDay(SEEN, 400 - 1, "web", 4);
    // CHURN: two small-team readers only, so "Other" must not be shown.
    await seedRead(CHURN, PEOPLE[3] ?? "", "person", SMALL);
    await seedRead(CHURN, PEOPLE[4] ?? "", "person", SMALL);
    await seedDay(CHURN, 2, "web", 1);
    // The hidden metric is read a lot.
    await seedRead(SECRET, PEOPLE[0] ?? "", "person", GROWTH);
    await seedDay(SECRET, 1, "web", 99);
    await seedDay(OPEN, 1, "web", 5, "dataset");
    await seedDay(REPORT, 1, "report", 7, "report");
    await seedDay(HIDDEN_REPORT, 1, "report", 70, "report");
    for (const [query, count, door, back] of [
      [`churn ${tag}`, 3, "mcp", 0],
      [`zz${tag}`, 1, "web", 2],
    ] as const)
      await migrator.query(
        `insert into search_miss (day, query, door, count) values ((now() at time zone 'UTC')::date - $4::int, $1, $2, $3)`,
        [query, door, count, back],
      );
    await migrator.query(
      `insert into audit_event (principal_kind, principal_id, via, request_id, action,
         resource_kind, resource_id, decision, status)
       values ('person', $1, 'mcp', $2, 'query', 'dataset', $3, 'deny', 'forbidden'),
              ('person', $1, 'mcp', $4, 'query', 'dataset', $3, 'allow', 'ok')`,
      [PEOPLE[0], randomUUID(), OPEN, randomUUID()],
    );
  })();
  return seeded;
}

const seen = (body: unknown) => JSON.stringify(body);
const request = (path: string, init: RequestInit = {}) =>
  send(`/api/v1${path}`, init, freshAddress(), app);
const get = (cookie: string, path: string) =>
  request(path, { headers: { cookie } });

it("holds the visibility predicate literally in each catalog statement of the usage report", () => {
  for (const [name, statement] of Object.entries(USAGE_REPORT_STATEMENTS))
    expect(statement, name).toContain(VISIBLE);
});

it("answers 401 without a credential on every usage route", async () => {
  for (const path of [
    "/usage?kind=metric",
    `/usage/metric/${SEEN}`,
    "/admin/usage",
  ])
    expect((await request(path)).status).toBe(401);
});

it("returns counts for one visible resource and never a principal id", async () => {
  await seed();
  const { cookie } = await signIn(["viewer"]);
  const answer = await get(cookie, `/usage/metric/${SEEN}`);
  expect(answer.status).toBe(200);
  const body = await json(answer);
  expect(body).toMatchObject({
    people_30d: 6,
    agents_30d: 2,
    reads_30d: 16,
    of: 3,
    rank: 1,
    doors: { web: 12, mcp: 3, api: 1, report: 0, sync: 0 },
    last_read_day: expect.any(String) as string,
    unused_days: null,
  });
  expect((body.weeks as number[]).length).toBe(13);
  expect(
    (body.weeks as number[]).reduce((a, b) => a + b, 0),
  ).toBeGreaterThanOrEqual(16);
  expect(body.teams).toEqual([
    { team: GROWTH, label: "Growth team", people: 3 },
    { team: "other", label: "Other", people: 3 },
  ]);
  for (const id of [...PEOPLE, `mcp:${PEOPLE[0] ?? ""}`, `sa-bot-${tag}`])
    expect(seen(body)).not.toContain(id);
  expect(seen(body)).not.toContain("principal");
});

it("names no access role as a team, however many of its people read", async () => {
  await seed();
  const { cookie } = await signIn(["viewer"]);
  const resource = await json(await get(cookie, `/usage/report/${REPORT}`));
  expect(resource.teams).toEqual([
    { team: "other", label: "Other", people: 3 },
  ]);
  const admin = await signIn(["admin"]);
  const report = await json(await get(admin.cookie, "/admin/usage?range=90d"));
  expect(seen(report.teams)).toContain(GROWTH);
  expect(seen(report)).not.toContain(OLD);
});

it("folds teams under three readers into Other and drops an Other under three", async () => {
  await seed();
  const { cookie } = await signIn(["viewer"]);
  const body = await json(await get(cookie, `/usage/metric/${CHURN}`));
  expect(body.people_30d).toBe(2);
  expect(body.teams).toEqual([]);
});

it("answers a resource the caller cannot see like a missing one and leaves it out of the batch", async () => {
  await seed();
  const { cookie } = await signIn(["viewer"]);
  const hidden = await get(cookie, `/usage/metric/${SECRET}`);
  const missing = await get(cookie, `/usage/metric/${OPEN}.nope_${tag}`);
  expect(hidden.status).toBe(404);
  expect(missing.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
  expect((await get(cookie, `/usage/report/${HIDDEN_REPORT}`)).status).toBe(
    404,
  );
  expect((await get(cookie, `/usage/report/${REPORT}`)).status).toBe(200);

  const list = await json(await get(cookie, "/usage?kind=metric"));
  const items = list.items as {
    key: string;
    reads_30d: number;
    unused_90d: boolean;
  }[];
  const keys = items.map((item) => item.key);
  expect(keys).toContain(SEEN);
  expect(keys).not.toContain(SECRET);
  expect(items.find((item) => item.key === SEEN)).toMatchObject({
    reads_30d: 16,
    unused_90d: false,
  });
  expect(items.find((item) => item.key === UNREAD)).toMatchObject({
    reads_30d: 0,
    unused_90d: true,
  });
  expect(seen(list)).not.toContain("principal");
  expect((await get(cookie, "/usage?kind=metric&extra=1")).status).toBe(400);
});

it("audits one describe row per usage read", async () => {
  await seed();
  recorded.length = 0;
  const { cookie } = await signIn(["viewer"]);
  await get(cookie, `/usage/metric/${SEEN}`);
  await get(cookie, "/usage?kind=metric");
  expect(recorded.filter((event) => event.resource.kind === "usage")).toEqual([
    expect.objectContaining({
      action: "describe",
      resource: { kind: "usage", id: `metric:${SEEN}` },
    }),
    expect.objectContaining({
      action: "describe",
      resource: { kind: "usage", id: "metric" },
    }),
  ]);
});

it("refuses the usage report to a viewer, and returns it to an admin without a principal id", async () => {
  await seed();
  const viewer = await signIn(["viewer"]);
  const refused = await get(viewer.cookie, "/admin/usage");
  expect(refused.status).toBe(403);
  expect((await json(refused)).error).toBe("forbidden");

  const admin = await signIn(["admin"]);
  const answer = await get(admin.cookie, "/admin/usage?range=90d");
  expect(answer.status).toBe(200);
  const body = await json(answer);
  const text = seen(body);
  for (const id of [...PEOPLE, `mcp:${PEOPLE[0] ?? ""}`, `sa-bot-${tag}`])
    expect(text).not.toContain(id);
  expect(text).not.toContain("principal_id");
  expect(body.range).toBe("90d");
  expect(body.quality_joined).toBe(false);
  expect((body.doors_weekly as unknown[]).length).toBe(13);

  const read = body.read_a_lot_documented_little as {
    key: string;
    reads: number;
    documentation_score: unknown;
  }[];
  expect(read.map((row) => row.key)).toContain(SEEN);
  expect(read.map((row) => row.key)).not.toContain(SECRET);
  expect(read.every((row) => row.documentation_score === null)).toBe(true);

  const notRead = body.not_read_90d as { items: { key: string }[] };
  expect(notRead.items.map((row) => row.key)).toContain(UNREAD);
  expect(notRead.items.map((row) => row.key)).not.toContain(SEEN);

  const missed = body.searches_missed as {
    query: string;
    count: number;
    suggestion: { id: string; text: string } | null;
  }[];
  expect(missed.find((row) => row.query === `churn ${tag}`)).toMatchObject({
    count: 3,
    suggestion: { id: `metric:${CHURN}` },
  });
  expect(missed.find((row) => row.query === `zz${tag}`)?.suggestion).toBeNull();

  const tools = (
    body.agent_tools as {
      tools: { tool: string; calls: number; refused: number }[];
    }
  ).tools;
  expect(tools.find((row) => row.tool === "query")).toMatchObject({
    calls: expect.any(Number) as number,
  });
  expect((tools.find((row) => row.tool === "query")?.refused ?? 0) >= 1).toBe(
    true,
  );

  const teams = body.teams as {
    team: string;
    readers: number;
    most_read_metric: string | null;
  }[];
  expect(teams.find((row) => row.team === GROWTH)).toMatchObject({
    readers: 3,
    most_read_metric: "Seen revenue",
  });
  expect((await get(admin.cookie, "/admin/usage?range=1y")).status).toBe(400);
});

const person = (roles: string[]): Principal => ({
  kind: "person",
  id: `person-${randomUUID()}`,
  roles,
  attributes: {},
  via: "browser",
  client_id: null,
});

it("refuses the usage report to service accounts and to impersonation", async () => {
  const report = createUsageReport({
    pool,
    act,
    audit,
    visibility,
    teams: [GROWTH, SMALL],
  });
  const query = new Map<string, string[]>();
  const service: Principal = { ...person(["admin"]), kind: "service_account" };
  await expect(report.read(service, randomUUID(), query)).rejects.toMatchObject(
    {
      status: 403,
      code: "forbidden",
    },
  );
  const impersonated: Principal = {
    ...person(["admin"]),
    impersonation: {
      id: randomUUID(),
      actor_person_id: "actor",
      actor_session_id: "session",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  };
  await expect(
    report.read(impersonated, randomUUID(), query),
  ).rejects.toMatchObject({ status: 403, code: "forbidden" });
});

const noLimit = { take: () => Promise.resolve({ allowed: true as const }) };
function searcher(searchPool: typeof pool) {
  return createSearchService({
    pool: searchPool,
    authorizer,
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    reports,
    audit,
    limiter: noLimit as never,
    embedder: null,
  });
}
const missCount = async (query: string) =>
  Number(
    (
      await migrator.query<{ n: string }>(
        "select coalesce(sum(count), 0) as n from search_miss where query = $1",
        [query],
      )
    ).rows[0]?.n ?? 0,
  );

it("records a search with no hit by normalized query and door, and stores no person", async () => {
  await seed();
  const word = `nohit${tag}`;
  const mcp: Principal = { ...person(["viewer"]), via: "mcp" };
  const search = searcher(pool);
  const answer = await search.search(mcp, {
    query: `  ${word.toUpperCase()}   Word `,
  });
  expect(answer.anchors).toEqual([]);
  await search.search(person(["viewer"]), { query: `${word} word` });
  expect(await missCount(`${word} word`)).toBe(2);
  const doors = await migrator.query<{ door: string; count: number }>(
    "select door, count from search_miss where query = $1 order by door",
    [`${word} word`],
  );
  expect(doors.rows).toEqual([
    { door: "mcp", count: 1 },
    { door: "web", count: 1 },
  ]);
  const columns = await migrator.query<{ column_name: string }>(
    "select column_name from information_schema.columns where table_name = 'search_miss'",
  );
  expect(columns.rows.map((row) => row.column_name).sort()).toEqual([
    "count",
    "day",
    "door",
    "query",
  ]);
});

it("drops long, empty and control-character queries", async () => {
  await seed();
  expect(normalizeMiss("x".repeat(81))).toBeNull();
  expect(normalizeMiss("x".repeat(80))).toBe("x".repeat(80));
  expect(normalizeMiss("   ")).toBeNull();
  expect(normalizeMiss("a\u0000b")).toBeNull();
  const long = `${tag} ${"y".repeat(100)}`;
  await searcher(pool).search(person(["viewer"]), { query: long });
  expect(await missCount(long.toLowerCase())).toBe(0);
});

it("does not fail a search when recording the miss fails", async () => {
  await seed();
  const failing = new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "query")
        return (sql: unknown, ...rest: unknown[]) =>
          typeof sql === "string" && sql.includes("search_miss")
            ? Promise.reject(new Error("search_miss is broken"))
            : (target.query as (...given: unknown[]) => unknown)(sql, ...rest);
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  const warnings: { message: string; fields: unknown }[] = [];
  const answer = await createSearchService({
    pool: failing,
    authorizer,
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    reports,
    audit,
    limiter: noLimit as never,
    embedder: null,
    logger: {
      ...logger,
      warn: (message, fields) => warnings.push({ message, fields }),
    },
  }).search(person(["viewer"]), {
    query: `broken${tag}`,
  });
  expect(answer.anchors).toEqual([]);
  expect(await missCount(`broken${tag}`)).toBe(0);
  // The failure is logged, and the log never holds what the reader typed.
  expect(warnings).toHaveLength(1);
  expect(JSON.stringify(warnings)).not.toContain(`broken${tag}`);
});

it("records no miss for a visitor, an impersonation or an export renderer", async () => {
  await seed();
  const search = searcher(pool);
  const word = `notareader${tag}`;
  const lease = {
    id: randomUUID(),
    actor_person_id: "actor",
    actor_session_id: "session",
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  for (const who of [
    { ...person(["viewer"]), kind: "anonymous" as const, id: "anonymous" },
    { ...person(["viewer"]), impersonation: lease },
    { ...person(["viewer"]), page_export: true },
  ] as Principal[])
    await search.search(who, { query: word }).catch(() => undefined);
  expect(await missCount(word)).toBe(0);
  await search.search(person(["viewer"]), { query: word });
  expect(await missCount(word)).toBe(1);
});

it("never claims more history than exists, and says when the rollup last ran", async () => {
  await seed();
  await migrator.query(
    "update usage_rollup_state set rolled_at = '2026-11-30T08:00:00Z'",
  );
  const { cookie } = await signIn(["viewer"]);
  const unread = await json(await get(cookie, `/usage/metric/${UNREAD}`));
  const { rows } = await migrator.query<{ first: string }>(
    "select min(day)::text as first from usage_day",
  );
  expect(unread).toMatchObject({
    last_read_day: null,
    unused_days: null,
    history_since: rows[0]?.first,
    computed_through: "2026-11-30T08:00:00.000Z",
  });
  const admin = await signIn(["admin"]);
  const report = await json(await get(admin.cookie, "/admin/usage"));
  expect(report.computed_through).toBe("2026-11-30T08:00:00.000Z");
  expect(report.history_since).toBe(rows[0]?.first);
  // The seeded history is longer than 90 days, so the window is 90 days.
  const { rows: since } = await migrator.query<{ day: string }>(
    "select ((now() at time zone 'UTC')::date - 89)::text as day",
  );
  expect((report.not_read_90d as { since: string }).since).toBe(since[0]?.day);
});

it("shows usage chips to an admin viewing as someone, and keeps the report, pins and saved refused", async () => {
  await seed();
  const admin = await signIn(["admin"]);
  const target = await signIn(["viewer"]);
  const { rows } = await migrator.query<{ id: string }>(
    'select id from "user" where email=$1',
    [target.email],
  );
  const started = await send(
    "/api/auth/impersonation/start",
    {
      method: "POST",
      headers: {
        cookie: admin.cookie,
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify({ person_id: rows[0]?.id }),
    },
    freshAddress(),
    app,
  );
  expect(started.status).toBe(200);
  const cookie = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  expect((await get(cookie, `/usage/metric/${SEEN}`)).status).toBe(200);
  expect((await get(cookie, "/usage?kind=metric")).status).toBe(200);
  for (const path of ["/admin/usage", "/me/pins", "/me/saved"]) {
    const refused = await get(cookie, path);
    expect(refused.status, path).toBe(403);
    expect((await json(refused)).code, path).toBe(
      "access.impersonation_read_only",
    );
  }
});

it("lists nothing as unused for 90 days while the kept history is shorter", async () => {
  await seed();
  const { cookie } = await signIn(["viewer"]);
  const listed = async () =>
    (
      (await json(await get(cookie, "/usage?kind=metric"))).items as {
        key: string;
        unused_90d: boolean;
      }[]
    ).find((item) => item.key === UNREAD)?.unused_90d;
  expect(await listed()).toBe(true);
  // Move the oldest history up so that it spans 49 days, then put it back.
  await migrator.query(
    `update usage_day set day = day + 350 where day <= (now() at time zone 'UTC')::date - 100`,
  );
  try {
    expect(await listed()).toBe(false);
  } finally {
    await migrator.query(
      `update usage_day set day = day - 350 where day >= (now() at time zone 'UTC')::date - 60 and day <= (now() at time zone 'UTC')::date - 40 and door = 'web' and resource_key = $1`,
      [SEEN],
    );
  }
  expect(await listed()).toBe(true);
});

// A sub page open to everyone under a parent only the "staff" reader may view.
const PARENT = `/usage-parent-${tag}`;
const SUB = `/usage-parent-${tag}/sub`;
const subPages = {
  pages: [
    {
      path: PARENT,
      title: "Parent",
      parent: null,
      parameter: null,
      audience: ["staff"],
    },
    {
      path: SUB,
      title: "Sub",
      parent: PARENT,
      parameter: null,
      audience: "everyone",
    },
  ],
  shell: { groups: [{ name: "Staff", pages: [PARENT] }] },
} as unknown as Pick<PageCatalog, "pages" | "shell">;
const staffOnly: Authorizer = {
  hasAdminPermission: () => Promise.resolve(true),
  authorize: (principal: Principal, _action, resources: AccessResource[]) =>
    Promise.resolve(
      resources.map(
        (resource) =>
          resource.id !== `page:${PARENT}` ||
          (principal as unknown as { id: string }).id === "staff-reader",
      ),
    ),
};
const subUsage = createResourceUsage({
  teams: [],
  pool,
  audit,
  visibility: createUsageVisibility({
    pool,
    authorizer: staffOnly,
    catalog,
    reports,
    pages: subPages,
  }),
});
const reader = (id: string) => ({ id, kind: "person" }) as unknown as Principal;

it("answers like a missing page for a sub page whose parent the reader cannot see", async () => {
  await expect(
    subUsage.one(reader("outsider"), "req-sub-one", "page", SUB),
  ).rejects.toMatchObject({ code: "node_not_found" });
});

it("leaves a sub page out of the page list when its parent is not visible", async () => {
  const listed = await subUsage.list(
    reader("outsider"),
    "req-sub-list",
    "page",
  );
  const keys = (listed.items as { key: string }[]).map((item) => item.key);
  expect(keys).not.toContain(SUB);
  expect(keys).not.toContain(PARENT);
});

it("shows a sub page to a reader who may see its parent too", async () => {
  const one = await subUsage.one(
    reader("staff-reader"),
    "req-sub-ok",
    "page",
    SUB,
  );
  expect(one.reads_30d).toBe(0);
  const listed = await subUsage.list(
    reader("staff-reader"),
    "req-sub-ok2",
    "page",
  );
  expect((listed.items as { key: string }[]).map((i) => i.key)).toContain(SUB);
});
