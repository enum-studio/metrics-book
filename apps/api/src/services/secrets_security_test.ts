import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt } from "jose";
import pg from "pg";
import { afterAll, beforeEach, expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import {
  postgresContainerId,
  roleUrl,
  superuserUrl,
} from "../../test/database.js";
import {
  API,
  approve,
  auth as oauthAuth,
  connect,
  declareApp,
  forge,
  json,
  redeem,
  register,
  send as sendForToken,
  signIn as signInForToken,
} from "../../test/mcp-harness.js";
import {
  BASE,
  build,
  enrolled,
  from,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { type AuditLog, createAuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import { createPreferences } from "./preferences.js";
import { createSecrets } from "./secrets.js";

// Who sees which secret, whatever a policy says, and where a name or a hint
// never goes: S5 to S8 of docs/specs/2026-12-15-secrets-screen.md. Every name,
// hint and report is made up.
const COMMIT = "a".repeat(40);
const OTHER_COMMIT = "b".repeat(40);
/** In each project name, so one found in a shared log or table came from here. */
const RUN = randomBytes(6).toString("hex").toUpperCase();

type Listed = {
  area: string;
  origin?: "core" | "project";
  containers?: string[];
  required?: boolean;
  held_by?: string;
  hint_allowed?: boolean;
};
const SHOP = `SOURCES__SHOP_${RUN}__ACCESS_TOKEN`;
const ERP = `SOURCES__ERP_${RUN}__PASSWORD`;
const OLD = `SOURCES__OLD_${RUN}__TOKEN`;
const WAREHOUSE = "DESTINATION__POSTGRES__CREDENTIALS__PASSWORD";
const LISTED: Record<string, Listed> = {
  DATABASE_URL: { area: "app_database", containers: ["api", "jobs"] },
  OPENAI_API_KEY: {
    area: "search",
    containers: ["api", "jobs"],
    required: false,
    hint_allowed: true,
  },
  GOOGLE_CLIENT_SECRET: {
    area: "sign_in",
    containers: ["api"],
    hint_allowed: true,
  },
  ALERT_SLACK_WEBHOOK_URL: { area: "monitoring", containers: ["alertmanager"] },
  INFISICAL_UNIVERSAL_AUTH_CLIENT_ID: {
    area: "provider",
    containers: ["api", "jobs"],
    held_by: "host",
  },
  [WAREHOUSE]: { area: "warehouse", origin: "project" },
  [SHOP]: { area: "pipelines", origin: "project", hint_allowed: true },
  [ERP]: { area: "pipelines", origin: "project" },
  // Its hint was withdrawn in git after jobs last reported one.
  [OLD]: { area: "pipelines", origin: "project", required: false },
};
const NAMES = Object.keys(LISTED);
const PIPELINES = [SHOP, ERP, OLD];
const catalog = NAMES.map((name, index) => {
  const listed = LISTED[name];
  const containers = listed?.containers ?? ["jobs"];
  return {
    position: index + 1,
    name,
    description: `Made up, number ${String(index + 1)}.`,
    how_to_get: "https://vendor.example.com/tokens",
    required: true,
    rotate_days: 90,
    containers,
    held_by: "",
    hint_allowed: false,
    origin: "core" as const,
    used_by: containers,
    ...listed,
    area: listed?.area ?? "",
  };
});
/**
 * What the reports hold: three that may be sent, and two that never may. Each
 * has a _ or a -, so no random id of letters and digits holds one by chance.
 */
const HINTS = {
  shop: "k_P9",
  api: "m-TA",
  otherContainer: "z_Q1",
  withdrawn: "w-Th",
  planted: "f_Rg",
};

const root = mkdtempSync(join(tmpdir(), "secrets-service-"));
mkdirSync(join(root, "catalog"));
writeFileSync(
  join(root, "catalog/secrets.json"),
  JSON.stringify({ secrets: catalog }),
);

// The spec's own example: the marketing lead lists pipeline secrets alone.
// The other roles are one level each, and the two last skip one.
const levels = startCerbosPolicy(
  {
    "secret.yaml": `
    - actions: [open]
      effect: EFFECT_ALLOW
      roles: [secret_opener, secret_lister, secret_hinter]
    - actions: [list]
      effect: EFFECT_ALLOW
      roles: [secret_lister, list_alone]
    - actions: [hint]
      effect: EFFECT_ALLOW
      roles: [secret_hinter]
`,
  },
  {
    "secret_readers.yaml": `apiVersion: api.cerbos.dev/v1
derivedRoles:
  name: secret_readers
  definitions:
    - name: secret_section_reader
      parentRoles: [admin, marketing_lead]
    - name: secret_name_reader
      parentRoles: [marketing_lead]
      condition:
        match:
          all:
            of:
              - expr: has(R.attr.area) && type(R.attr.area) == string
              - expr: R.attr.area == "pipelines"
    - name: secret_hint_reader
      parentRoles: [admin]
`,
  },
  { decisionLog: true },
);
const everything = startCerbosPolicy({
  "secret.yaml": `
    - actions: [open, list, hint]
      effect: EFFECT_ALLOW
      roles: ["*"]
`,
});

const admin = new pg.Pool({ connectionString: superuserUrl() });
const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const lines: string[] = [];
const logger = createLogger("debug", (line) => lines.push(line));
const service = (over: Partial<Parameters<typeof createSecrets>[0]> = {}) =>
  createSecrets({
    pool,
    authorizer: createAuthorizer(levels.url),
    audit,
    projectRoot: root,
    gitSha: COMMIT,
    baseUrl: new URL(BASE),
    ...over,
  });
const appWith = (over?: Partial<Parameters<typeof createSecrets>[0]>) =>
  build([], {}, logger, { secrets: service(over) });
const built = appWith();

const write = (by: pg.Pool, items: object[], commit = COMMIT) =>
  by.query("select public.secret_report_write($1, $2, $3::jsonb)", [
    commit,
    "0001",
    JSON.stringify(items),
  ]);
const set = (name: string, hint: string | null = null) => ({
  name,
  state: "set",
  hint,
  change_mark: "1234",
});
const FROM_JOBS = [
  set("DATABASE_URL"),
  set("OPENAI_API_KEY", HINTS.otherContainer),
  set(WAREHOUSE),
  set(SHOP, HINTS.shop),
  { name: ERP, state: "missing" },
  set(OLD, HINTS.withdrawn),
  // Whatever holds jobs' login can write these: a name git does not have, and
  // a hint for a secret only the api holds.
  set(`PLANTED_${RUN}`, HINTS.planted),
  set("GOOGLE_CLIENT_SECRET", HINTS.planted),
];
/** Moves one container's report back in time. */
const age = (container: string, by: string) =>
  admin.query(
    "update secret_report set reported_at = reported_at - $2::interval where container = $1",
    [container, by],
  );

beforeEach(async () => {
  lines.length = 0;
  await admin.query("truncate secret_report, secret_report_item");
  await write(pool, [
    set("DATABASE_URL"),
    set("OPENAI_API_KEY", HINTS.api),
    set("GOOGLE_CLIENT_SECRET"),
  ]);
  await write(jobs, FROM_JOBS);
  await admin.query(
    `update secret_report_item set since = date_trunc('day', now(), 'UTC') - interval '10 days'
       where since is not null`,
  );
  // Seen to change 100 days ago, so its 90 days have passed, and maybe since.
  await admin.query(
    `update secret_report_item set since = date_trunc('day', now(), 'UTC') - interval '100 days',
       since_exact = true, maybe_since = date_trunc('day', now(), 'UTC') - interval '1 day'
     where name = $1`,
    [SHOP],
  );
});
afterAll(async () => {
  levels.close();
  everything.close();
  await admin.query("truncate secret_report, secret_report_item");
  await Promise.all([admin, pool, jobs, auditPool].map((each) => each.end()));
  rmSync(root, { recursive: true });
});

const get = (
  path: "" | "/hints",
  headers: Record<string, string>,
  app = built.app,
) => from(app, `/api/v1/admin/secrets${path}`, { headers });
const withCookie = (cookie: string) => ({ cookie, origin: BASE });
async function read(
  path: "" | "/hints",
  headers: Record<string, string>,
  app = built.app,
) {
  const response = await get(path, headers, app);
  const text = await response.text();
  return {
    status: response.status,
    requestId: response.headers.get("x-request-id") ?? "",
    cache: response.headers.get("cache-control"),
    answer: JSON.parse(text) as Record<string, unknown>,
    /** All that left the api: the body and every header. */
    whole: `${text}\n${[...response.headers].map((each) => each.join(": ")).join("\n")}`,
  };
}
/** Nothing of a secret in the text but these names and hints. */
function holdsOnly(text: string, names: string[], hints: string[] = []) {
  for (const { name, position } of catalog)
    if (!names.includes(name)) {
      expect(text).not.toContain(name);
      expect(text).not.toContain(`number ${String(position)}.`);
    }
  expect(text).not.toContain(`PLANTED_${RUN}`);
  for (const hint of Object.values(HINTS))
    if (!hints.includes(hint)) expect(text).not.toContain(hint);
}
async function rowsOf(requestId: string) {
  const { rows } = await admin.query(
    `select principal_id is not null as who, action, resource_kind || '/' || resource_id as resource,
       decision, status, reason, "before", "after"
     from audit_event where request_id = $1 order by id`,
    [requestId],
  );
  return rows as Record<string, unknown>[];
}
const opened = {
  who: true,
  action: "open_secrets",
  resource: "secret/section",
  decision: "allow",
  status: "ok",
  reason: null,
  before: null,
  after: null,
};
const answered = (action: string, names: string[]) => ({
  ...opened,
  action,
  after: {
    commit: COMMIT,
    secrets: catalog
      .filter(({ name }) => names.includes(name))
      .map(({ position }) => position),
  },
});
const refused = (reason: string) => ({
  ...opened,
  decision: "deny",
  status: "forbidden",
  reason,
});
const FORBIDDEN = {
  error: "forbidden",
  message: "You cannot open Secrets. Ask an admin for access.",
  field: "permission",
  value: "open",
  rule: "secret/open, and a person's own browser session or mb with secrets:read",
  suggestion: "Ask an admin for access to Secrets.",
};
const HINTS_FORBIDDEN = {
  ...FORBIDDEN,
  rule: "secret/open and a person's own browser session",
};
/** What mb is told when a fresh grant is all it lacks. */
const needsGrant = (scope: string) => ({
  error: "secrets.scope_required",
  message: "Reading the stack's secrets through mb requires secrets:read.",
  field: "scope",
  value: scope,
  rule: "secrets:read, granted to mb for at most one hour",
  suggestion: `mb login --scopes secrets:read --url ${BASE}`,
});
const SUMMARY = {
  total: 9,
  // DATABASE_URL, OPENAI_API_KEY, GOOGLE_CLIENT_SECRET, the warehouse's, SHOP and OLD.
  set: 6,
  missing: 1,
  not_set: 0,
  not_reported: 1,
  held_on_server: 1,
  due: 1,
};
const day = (offset: number) => {
  const at = new Date();
  at.setUTCHours(0, 0, 0, 0);
  at.setUTCDate(at.getUTCDate() + offset);
  return at.toISOString();
};
const line = (container: string, over: Record<string, unknown> = {}) => ({
  container,
  state: "set",
  since: day(-10),
  since_exact: false,
  maybe_since: null,
  rotate_by: day(80),
  due: false,
  ...over,
});
const undated = { since: null, rotate_by: null };
const silent = (container: string) =>
  line(container, { state: "not_reported", ...undated });
const STATES: Record<string, [string, ReturnType<typeof line>[]]> = {
  DATABASE_URL: ["set", [line("api"), line("jobs")]],
  OPENAI_API_KEY: ["set", [line("api"), line("jobs")]],
  GOOGLE_CLIENT_SECRET: ["set", [line("api")]],
  ALERT_SLACK_WEBHOOK_URL: ["not_reported", [silent("alertmanager")]],
  INFISICAL_UNIVERSAL_AUTH_CLIENT_ID: [
    "held_on_server",
    [silent("api"), silent("jobs")],
  ],
  [WAREHOUSE]: ["set", [line("jobs")]],
  [SHOP]: [
    "set",
    [
      line("jobs", {
        since: day(-100),
        since_exact: true,
        maybe_since: day(-1),
        rotate_by: day(-10),
        due: true,
      }),
    ],
  ],
  [ERP]: ["missing", [line("jobs", { state: "missing", ...undated })]],
  [OLD]: ["set", [line("jobs")]],
};
const rowsFor = (names: string[]) =>
  catalog
    .filter(({ name }) => names.includes(name))
    .map(({ name, ...each }) => ({
      name,
      description: each.description,
      how_to_get: each.how_to_get,
      area: each.area,
      origin: each.origin,
      used_by: each.used_by,
      required: each.required,
      rotate_days: 90,
      state: STATES[name]?.[0],
      containers: STATES[name]?.[1],
    }));
const anyDate: unknown = expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/);
const reporter = (container: string, over = {}) => ({
  container,
  reported_at: anyDate,
  stale: false,
  other_version: false,
  ...over,
});
type Hint = { container: string; hint: string };
const SHOP_HINT = { container: "jobs", hint: HINTS.shop };
const API_HINT = { container: "api", hint: HINTS.api };
const JOBS_HINT = { container: "jobs", hint: HINTS.otherContainer };
/** What the hints route says of these names: each container's hint, or that there is none. */
const hintsFor = (names: string[], found: Record<string, Hint[]> = {}) => ({
  hints: Object.fromEntries(names.map((name) => [name, found[name] ?? []])),
});

it.each([
  { role: "viewer", opens: false },
  { role: "list_alone", opens: false },
  { role: "secret_opener", opens: true, names: [], hints: [] },
  { role: "secret_hinter", opens: true, names: [], hints: [] },
  { role: "marketing_lead", opens: true, names: PIPELINES, hints: [] },
  { role: "secret_lister", opens: true, names: NAMES, hints: [] },
  { role: "admin", opens: true, names: NAMES, hints: NAMES },
])(
  "answers $role with its own level and nothing of a higher one",
  async ({ role, opens, names = [], hints = [] }) => {
    const headers = withCookie(await signIn(built, [role]));
    const list = await read("", headers);
    const last4 = await read("/hints", headers);
    expect([list.cache, last4.cache]).toEqual(["no-store", "no-store"]);
    if (!opens) {
      for (const [refusal, answer] of [
        [list, FORBIDDEN],
        [last4, HINTS_FORBIDDEN],
      ] as const) {
        expect(refusal.status).toBe(403);
        expect(refusal.answer).toEqual(answer);
        holdsOnly(refusal.whole, []);
        expect(await rowsOf(refusal.requestId)).toEqual([refused("policy")]);
      }
      return;
    }
    expect([list.status, last4.status]).toEqual([200, 200]);
    expect(list.answer).toEqual({
      summary: SUMMARY,
      containers: [reporter("api"), reporter("jobs")],
      secrets: rowsFor(names),
      not_shown: NAMES.length - names.length,
    });
    holdsOnly(list.whole, names);
    // Where jobs holds another value than the api, each has its own hint, in
    // the order of the secret's containers. A withdrawn or planted one is never sent.
    const sent = { [SHOP]: [SHOP_HINT], OPENAI_API_KEY: [API_HINT, JOBS_HINT] };
    expect(last4.answer).toEqual(hintsFor(hints, sent));
    holdsOnly(
      last4.whole,
      hints,
      hints.length ? [HINTS.shop, HINTS.api, HINTS.otherContainer] : [],
    );
    // The log says which were answered, by position at this commit: every name
    // the hints route gave, then those whose hints it sent.
    expect(await rowsOf(list.requestId)).toEqual([
      opened,
      ...(names.length ? [answered("list_secrets", names)] : []),
    ]);
    expect(await rowsOf(last4.requestId)).toEqual([
      opened,
      ...(hints.length
        ? [
            answered("list_secrets", hints),
            answered("read_secret_hints", Object.keys(sent)),
          ]
        : []),
    ]);
  },
);

it("records the names the hints route answers when no hint is fresh", async () => {
  await age("api", "3 hours 1 minute");
  await age("jobs", "3 hours 1 minute");
  const headers = withCookie(await signIn(built, ["admin"]));
  const last4 = await read("/hints", headers);
  expect(last4.status).toBe(200);
  expect(last4.answer).toEqual(hintsFor(NAMES));
  holdsOnly(last4.whole, NAMES);
  expect(await rowsOf(last4.requestId)).toEqual([
    opened,
    answered("list_secrets", NAMES),
  ]);
});

it("decides on more secrets than one Cerbos check takes", async () => {
  // Cerbos takes 50. A third is in pipelines, so the second check's answers
  // would differ if they were read as the first's.
  const many = Array.from({ length: 60 }, (_, index) => ({
    position: index + 1,
    name: `MANY_${RUN}_${String(index + 1)}__TOKEN`,
    description: "Made up.",
    how_to_get: "",
    required: true,
    rotate_days: 90,
    containers: ["jobs"],
    held_by: "",
    hint_allowed: false,
    origin: "project",
    area: index % 3 === 0 ? "pipelines" : "connections",
    used_by: [],
  }));
  const projectRoot = mkdtempSync(join(root, "many-"));
  mkdirSync(join(projectRoot, "catalog"));
  writeFileSync(
    join(projectRoot, "catalog/secrets.json"),
    JSON.stringify({ secrets: many }),
  );
  const wide = appWith({ projectRoot });
  const row = (action: string, secrets: typeof many) => ({
    ...opened,
    action,
    after: {
      commit: COMMIT,
      secrets: secrets.map(({ position }) => position),
    },
  });
  for (const [role, shown, hinted] of [
    ["admin", many, many],
    ["marketing_lead", many.filter(({ area }) => area === "pipelines"), []],
  ] as [string, typeof many, typeof many][]) {
    const headers = withCookie(await signIn(wide, [role]));
    const list = await read("", headers, wide.app);
    expect(list.status, role).toBe(200);
    expect(list.answer).toMatchObject({
      summary: { total: 60 },
      secrets: shown.map(({ name }) => ({ name })),
      not_shown: 60 - shown.length,
    });
    expect(await rowsOf(list.requestId)).toEqual([
      opened,
      row("list_secrets", shown),
    ]);
    const last4 = await read("/hints", headers, wide.app);
    expect(last4.answer).toEqual(hintsFor(hinted.map(({ name }) => name)));
    expect(await rowsOf(last4.requestId)).toEqual([
      opened,
      ...(hinted.length ? [row("list_secrets", hinted)] : []),
    ]);
  }
});

it("never asks Postgres for a hint to answer the names", async () => {
  const asked: { sql: string; rows: string }[] = [];
  const recording = {
    query: async (sql: string, values?: unknown[]) => {
      const result = await pool.query(sql, values);
      asked.push({ sql, rows: JSON.stringify(result.rows) });
      return result;
    },
  } as unknown as pg.Pool;
  const recorded = appWith({ pool: recording });
  const headers = withCookie(await signIn(recorded, ["admin"]));
  expect((await read("", headers, recorded.app)).status).toBe(200);
  expect(asked).toHaveLength(2);
  for (const { sql, rows } of asked) {
    // Not by name, and not with the whole row.
    expect(sql).not.toMatch(/hint|\*/i);
    for (const hint of Object.values(HINTS)) expect(rows).not.toContain(hint);
  }
  // The hints read does ask, so the recorder sees what the service sends.
  asked.length = 0;
  expect((await read("/hints", headers, recorded.app)).status).toBe(200);
  expect(asked).toHaveLength(1);
  expect(asked[0]?.sql).toMatch(/hint/);
  expect(asked[0]?.rows).toContain(HINTS.shop);
});

it("sends no hint from a report over 3 hours old or from another commit, and says which", async () => {
  const headers = withCookie(await signIn(built, ["admin"]));
  const state = async () => ({
    list: (await read("", headers)).answer,
    hints: (await read("/hints", headers)).answer,
  });
  await age("jobs", "2 hours 59 minutes");
  expect((await state()).hints).toEqual(
    hintsFor(NAMES, {
      [SHOP]: [SHOP_HINT],
      OPENAI_API_KEY: [API_HINT, JOBS_HINT],
    }),
  );
  await age("jobs", "2 minutes");
  const stale = await state();
  expect(stale.hints).toEqual(hintsFor(NAMES, { OPENAI_API_KEY: [API_HINT] }));
  // The rows keep their last state.
  expect(stale.list).toMatchObject({
    summary: SUMMARY,
    containers: [reporter("api"), reporter("jobs", { stale: true })],
    secrets: rowsFor(NAMES),
  });
  await write(jobs, FROM_JOBS, OTHER_COMMIT);
  const other = await state();
  expect(other.hints).toEqual(hintsFor(NAMES, { OPENAI_API_KEY: [API_HINT] }));
  expect(other.list).toMatchObject({
    containers: [reporter("api"), reporter("jobs", { other_version: true })],
  });
  // An api of that commit takes jobs' hints, and no longer the other report's.
  const next = appWith({ gitSha: OTHER_COMMIT });
  const cookie = withCookie(await signIn(next, ["admin"]));
  expect((await read("/hints", cookie, next.app)).answer).toEqual(
    hintsFor(NAMES, { [SHOP]: [SHOP_HINT], OPENAI_API_KEY: [JOBS_HINT] }),
  );
});

it("counts nothing as set before a container has reported", async () => {
  await admin.query("truncate secret_report, secret_report_item");
  const headers = withCookie(await signIn(built, ["admin"]));
  const { answer } = await read("", headers);
  const never = { reported_at: null };
  expect(answer).toMatchObject({
    summary: {
      ...SUMMARY,
      set: 0,
      missing: 0,
      not_reported: 8,
      due: 0,
    },
    containers: [reporter("api", never), reporter("jobs", never)],
  });
});

const READ = { scope: "metrics:read" };
const WRITE = { scope: "metrics:read access:write" };
const SECRETS = { scope: "metrics:read secrets:read" };

/** mb's token for a person, from the device flow: what `mb login --scopes` does. */
async function mbToken(cookie: string, scope: string) {
  const post = (path: string, fields: Record<string, string>, headers = {}) =>
    sendForToken(path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    });
  const client = { client_id: "mb-cli", resource: API };
  const device = await json(
    await post("/api/auth/device/code", { ...client, scope }),
  );
  const user_code = String(device.user_code);
  const steps: Record<string, string>[] = [
    { user_code },
    { user_code, decision: "approve" },
  ];
  for (const fields of steps)
    expect(
      (await post("/device", fields, { cookie, origin: BASE })).status,
    ).toBe(200);
  return json(
    await post("/api/auth/oauth2/token", {
      ...client,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: String(device.device_code),
    }),
  );
}

it("lets mb read the names its person may list, and nothing else, for an hour of secrets:read", async () => {
  const app = createApp({
    pool,
    auth: oauthAuth,
    gitSha: COMMIT,
    logger,
    secrets: service(),
  });
  for (const [role, names] of [
    ["marketing_lead", PIPELINES],
    ["secret_opener", []],
    ["admin", NAMES],
  ] as [string, string[]][]) {
    const { cookie } = await signInForToken([role]);
    const grant = await mbToken(cookie, "secrets:read");
    expect(grant.scope).toBe("metrics:read secrets:read");
    expect(grant.refresh_token).toBeUndefined();
    const headers = {
      authorization: `Bearer ${String(grant.access_token)}`,
    };
    const list = await read("", headers, app);
    expect(list.status, role).toBe(200);
    expect(list.cache).toBe("no-store");
    expect(list.answer, role).toEqual({
      summary: SUMMARY,
      containers: [reporter("api"), reporter("jobs")],
      secrets: rowsFor(names),
      not_shown: NAMES.length - names.length,
    });
    holdsOnly(list.whole, names);
    expect(await rowsOf(list.requestId)).toEqual([
      opened,
      ...(names.length ? [answered("list_secrets", names)] : []),
    ]);
    const last4 = await read("/hints", headers, app);
    expect([last4.status, last4.answer]).toEqual([403, HINTS_FORBIDDEN]);
    holdsOnly(last4.whole, []);
  }
  // The scope opens nothing the policy refuses.
  const viewer = await signInForToken(["viewer"]);
  const grant = await mbToken(viewer.cookie, "secrets:read");
  const refusal = await read(
    "",
    { authorization: `Bearer ${String(grant.access_token)}` },
    app,
  );
  expect([refusal.status, refusal.answer]).toEqual([403, FORBIDDEN]);
  expect(await rowsOf(refusal.requestId)).toEqual([refused("policy")]);
});

/** Cerbos may not even be asked of a caller the floor refuses. */
const neverAsked: Authorizer = {
  hasAdminPermission: () => Promise.reject(new Error("asked")),
  authorize: () => Promise.reject(new Error("asked")),
};

it("refuses every service account, token and app that a policy allowing everyone would let in", async () => {
  const open = service({ authorizer: createAuthorizer(everything.url) });
  const account = await withApiKeys({ roles: ["admin"] });
  const pair = await enrolled({ roles: ["admin"] });
  const { access_token: pairToken } = await json(await pair.token());
  const appFor = (auth: (typeof built)["auth"]) =>
    createApp({
      pool,
      auth,
      gitSha: COMMIT,
      logger,
      secrets: open,
      preferences: createPreferences({
        pool,
        authorizer: createAuthorizer(everything.url),
        audit,
      }),
    });
  const person = await signInForToken(["admin"]);
  const connector = await connect(undefined, {
    signedIn: person,
    client: await register(),
  });
  const cli = (changes: Record<string, unknown>) =>
    forge(connector, { aud: API, azp: "mb-cli", ...changes });
  const declared = await declareApp();
  const { code, verifier } = await approve(
    declared.client,
    person.cookie,
    "profile offline_access metrics:read",
    API,
  );
  const { access_token: appToken } = await json(
    await redeem(declared.client, code, verifier, API),
  );
  const now = Math.floor(Date.now() / 1000);
  const oauth = appFor(oauthAuth);
  type App = (typeof built)["app"];
  const cases: [string, App, string, number, string | null][] = [
    [
      "an API key",
      build([account.declared], {}, logger, { secrets: open }).app,
      (await account.make()).key,
      403,
      "service_account",
    ],
    [
      "a service account's token",
      build([pair.declared], {}, logger, { secrets: open }).app,
      String(pairToken),
      403,
      "service_account",
    ],
    ["a connector's token", oauth, connector.accessToken, 401, null],
    [
      "a connector's token for the API",
      oauth,
      await forge(connector, { aud: API }),
      403,
      "session_required",
    ],
    ["a declared app", oauth, String(appToken), 403, "session_required"],
    ["mb's read token", oauth, await cli(READ), 403, "scope_required"],
    ["mb's write token", oauth, await cli(WRITE), 403, "scope_required"],
    [
      "mb with an expired secrets:read",
      oauth,
      await cli({ ...SECRETS, iat: now - 7200, exp: now - 3600 }),
      401,
      null,
    ],
    [
      "mb with secrets:read for more than an hour",
      oauth,
      await cli({ ...SECRETS, iat: now, exp: now + 7200 }),
      401,
      null,
    ],
    // secrets:read in any other client's token, were one ever signed.
    [
      "a connector with secrets:read",
      oauth,
      await forge(connector, { aud: API, ...SECRETS }),
      401,
      null,
    ],
    [
      "a declared app with secrets:read",
      oauth,
      await forge(connector, { aud: API, azp: declared.client, ...SECRETS }),
      401,
      null,
    ],
    [
      "a service account with secrets:read",
      oauth,
      await forge(connector, {
        aud: API,
        azp: "sa:made_up",
        sub: "sa:made_up",
        sid: undefined,
        exp: now + 300,
        iat: now,
        ...SECRETS,
      }),
      401,
      null,
    ],
    ["no credential", oauth, "", 401, null],
  ];
  for (const [who, app, token, status, reason] of cases)
    for (const path of ["", "/hints"] as const) {
      const answer = await read(
        path,
        token === "" ? {} : { authorization: `Bearer ${token}` },
        app,
      );
      expect(answer.status, who).toBe(status);
      holdsOnly(answer.whole, []);
      if (reason === null) continue;
      // No scope opens the hints, so nothing tells mb to ask for one.
      const names = path === "";
      const scope = reason === "scope_required" && names;
      expect(answer.answer, who).toEqual(
        scope
          ? needsGrant(String(decodeJwt(token).scope))
          : names
            ? FORBIDDEN
            : HINTS_FORBIDDEN,
      );
      expect(await rowsOf(answer.requestId), who).toEqual([
        refused(
          reason === "scope_required" && !names ? "session_required" : reason,
        ),
      ]);
    }
  // With the scope, mb reads the names and still no hint.
  const granted = { authorization: `Bearer ${await cli(SECRETS)}` };
  const names = await read("", granted, oauth);
  expect(names.status).toBe(200);
  expect(names.answer).toMatchObject({ not_shown: 0 });
  holdsOnly(names.whole, NAMES);
  const last4 = await read("/hints", granted, oauth);
  expect([last4.status, last4.answer]).toEqual([403, HINTS_FORBIDDEN]);
  holdsOnly(last4.whole, []);
  expect(await rowsOf(last4.requestId)).toEqual([refused("session_required")]);
  const profile = await from(oauth, "/api/v1/me", { headers: granted });
  expect(await profile.text()).not.toContain('"may_open_secrets":true');
  // The same person in the browser is let in, so each refusal was the token's.
  const session = await read("", withCookie(person.cookie), oauth);
  expect(session.status).toBe(200);
  expect(session.answer).toMatchObject({ not_shown: 0 });
  // The profile says the same of each, and writes no refusal for asking.
  for (const [headers, may_open_secrets] of [
    [withCookie(person.cookie), true],
    [{ authorization: `Bearer ${String(appToken)}` }, false],
  ] as const) {
    const me = await from(oauth, "/api/v1/me", { headers });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      may_admin: true,
      may_open_secrets,
    });
    expect(
      (await rowsOf(me.headers.get("x-request-id") ?? "")).map(
        ({ action, decision }) => [action, decision],
      ),
    ).toEqual([
      ["get_me", "allow"],
      ["get_me", "allow"],
    ]);
  }
});

it("refuses the same callers inside the service, before Cerbos is asked", async () => {
  const connection = { kind: "session" as const, id: "made-up" };
  const caller: Principal = {
    kind: "person",
    id: "made-up",
    roles: ["admin"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection,
  };
  const secrets = service({ authorizer: neverAsked });
  for (const [over, reason] of [
    [{ kind: "anonymous", id: "anonymous" }, "anonymous"],
    [{ kind: "service_account" }, "service_account"],
    [{ via: "mcp" }, "session_required"],
    [{ via: "download_link" }, "session_required"],
    [{ via: "alert_check" }, "session_required"],
    [{ page_export: {} }, "page_export"],
  ] as [Partial<Principal>, string][])
    for (const read of ["list", "hints"] as const) {
      const requestId = randomUUID();
      await expect(
        secrets[read]({ ...caller, ...over }, requestId),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });
      const [row, ...rest] = await rowsOf(requestId);
      expect([row, rest]).toEqual([refused(reason), []]);
    }
  // mb, with each thing the names need taken away in turn.
  const now = Date.now();
  const grant = {
    kind: "oauth" as const,
    id: "mb-cli",
    sessionId: "made-up",
    issuedAt: now - 60_000,
    expiresAt: now + 3_540_000,
  };
  const mb: Principal = {
    ...caller,
    via: "api",
    client_id: "mb-cli",
    connection: grant,
    scopes: ["metrics:read", "secrets:read"],
  };
  // One who views as another person is in secrets.test.ts: the audit log takes
  // an impersonation only from a live one.
  for (const [over, reason] of [
    [{ scopes: ["metrics:read"] }, "scope_required"],
    [{ scopes: ["metrics:read", "access:write"] }, "scope_required"],
    [{ connection: { ...grant, expiresAt: now - 1 } }, "grant_expired"],
    [
      { connection: { ...grant, expiresAt: grant.issuedAt + 3_600_001 } },
      "grant_too_long",
    ],
    [{ client_id: "app:made_up" }, "session_required"],
    [{ connection: { ...grant, id: "made-up" } }, "session_required"],
    [{ via: "mcp" }, "session_required"],
  ] as [Partial<Principal>, string][])
    for (const read of ["list", "hints"] as const) {
      const requestId = randomUUID();
      const scoped = /^(scope|grant)_/.test(reason);
      await expect(
        secrets[read]({ ...mb, ...over }, requestId),
      ).rejects.toMatchObject({
        status: 403,
        code:
          scoped && read === "list" ? "secrets.scope_required" : "forbidden",
      });
      expect(await rowsOf(requestId)).toEqual([
        refused(scoped && read === "hints" ? "session_required" : reason),
      ]);
    }
});

it("answers 503 with no count when Cerbos or Postgres cannot answer, or the list is not in the image", async () => {
  const empty = mkdtempSync(join(root, "empty-"));
  const leaky = {
    query: () =>
      Promise.reject(new Error(`duplicate key (${SHOP}, ${HINTS.shop})`)),
  } as unknown as pg.Pool;
  for (const [over, last] of [
    [
      { authorizer: createAuthorizer(new URL("http://127.0.0.1:1")) },
      {
        ...refused("authorizer_unavailable"),
        status: "unavailable",
      },
    ],
    [{ pool: leaky }, opened],
    [{ projectRoot: empty }, opened],
  ] as const) {
    const down = appWith(over);
    const headers = withCookie(await signIn(down, ["admin"]));
    for (const path of ["", "/hints"] as const) {
      const answer = await read(path, headers, down.app);
      expect(answer.status).toBe(503);
      expect(answer.answer).toMatchObject({ error: "unavailable" });
      holdsOnly(answer.whole, []);
      expect(await rowsOf(answer.requestId)).toEqual([last]);
    }
  }
  expect(lines.length).toBeGreaterThan(0);
  holdsOnly(lines.join("\n"), []);
});

it("answers nothing before its row is written, and nothing when it cannot be", async () => {
  const cookie = await signIn(built, ["admin"]);
  for (const [path, action] of [
    ["", "list_secrets"],
    ["/hints", "list_secrets"],
    ["/hints", "read_secret_hints"],
  ] as const) {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = () => {};
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const slow: AuditLog = {
      async record(event) {
        if (event.action === action) {
          reached();
          await held;
        }
        await audit.record(event);
      },
    };
    let done = false;
    const answer = read(path, withCookie(cookie), appWith({ audit: slow }).app);
    void answer.then(() => {
      done = true;
    });
    await waiting;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    release();
    expect((await answer).status).toBe(200);
    for (const failing of ["open_secrets", action]) {
      const broken: AuditLog = {
        record: (event) =>
          event.action === failing
            ? Promise.reject(new Error("the disk is full"))
            : audit.record(event),
      };
      const refusal = await read(
        path,
        withCookie(cookie),
        appWith({ audit: broken }).app,
      );
      expect(refusal.status, failing).toBe(503);
      holdsOnly(refusal.whole, []);
    }
  }
  // The field is these two reads' alone, so no other row can hold positions.
  const requestId = randomUUID();
  await expect(
    audit.record({
      principal: {
        kind: "person",
        id: "made-up",
        roles: [],
        attributes: {},
        via: "browser",
        client_id: null,
      },
      requestId,
      action: "query",
      resource: { kind: "dataset", id: "made-up" },
      decision: "allow",
      secrets: { commit: COMMIT, positions: [1] },
    }),
  ).rejects.toThrow("Only a read of secrets");
  expect(await rowsOf(requestId)).toEqual([]);
});

it("leaves no name and no hint in any log or table but the reports", async () => {
  const since = new Date(Date.now() - 1000).toISOString();
  for (const role of [
    "viewer",
    "secret_opener",
    "marketing_lead",
    "secret_lister",
    "admin",
  ]) {
    const headers = withCookie(await signIn(built, [role]));
    await read("", headers);
    await read("/hints", headers);
  }
  // The api logs the route and the request, and nothing of the answer.
  const api = lines.join("\n");
  expect(api).toContain("/api/v1/admin/secrets/hints");
  holdsOnly(api, []);
  // The stack leaves Cerbos's decision log off. This one has it on, and logs each
  // decision whole: positions and areas, never a name.
  const cerbos = levels.logs();
  expect(cerbos).toContain('"secret-7"');
  expect(cerbos).toContain('"pipelines"');
  holdsOnly(cerbos, []);
  // Other tests share this server, so look for what only this one wrote. The
  // error names the marker, which shows the log was read in time, and the
  // statement follows it whole, which shows a leaked one would be here too.
  const marker = `logged_${RUN.toLowerCase()}`;
  await expect(pool.query("select $1::int", [marker])).rejects.toThrow();
  let postgres = "";
  await expect
    .poll(
      () => {
        const read = spawnSync(
          "docker",
          ["logs", "--since", since, postgresContainerId()],
          { encoding: "utf8", maxBuffer: 2 ** 28 },
        );
        expect(read.status, read.stderr).toBe(0);
        postgres = read.stdout + read.stderr;
        return postgres;
      },
      { timeout: 10_000 },
    )
    .toMatch(
      new RegExp(
        `\\[(\\d+)\\] ERROR: .*${marker}[^]*\\[\\1\\] STATEMENT: +select \\$1::int`,
      ),
    );
  const { rows: tables } = await admin.query<{ name: string }>(
    `select quote_ident(schemaname) || '.' || quote_ident(tablename) as name from pg_tables
     where schemaname not in ('pg_catalog', 'information_schema') and tablename <> 'secret_report_item'`,
  );
  expect(tables.map(({ name }) => name)).toContain("public.audit_event");
  const texts = [postgres];
  for (const { name } of tables) {
    const { rows } = await admin.query<{ text: string | null }>(
      `select string_agg(each::text, e'\\n') as text from ${name} each`,
    );
    texts.push(rows[0]?.text ?? "");
  }
  for (const text of texts) {
    expect(text).not.toContain(RUN);
    for (const hint of [HINTS.shop, HINTS.api, HINTS.otherContainer])
      expect(text).not.toContain(hint);
  }
});
