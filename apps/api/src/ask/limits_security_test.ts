import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { cerbosUrl, createCliDatabase } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAskLedger, type AskLedger } from "./ledger.js";
import { createAskLimits, type AskLimits } from "./limits.js";

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let auditPool: pg.Pool;
let ledger: AskLedger;
let limits: AskLimits;

function person(id: string, roles: string[]): Principal {
  return {
    kind: "person",
    id,
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: `${id}-session` },
  };
}
const admin = person("ask-admin", ["admin"]);
const alex = person("ask-alex", ["analyst"]);
const sam = person("ask-sam", ["analyst"]);

function cli(scopes: string[], age = 1000): Principal {
  const now = Date.now();
  return {
    ...admin,
    via: "api",
    client_id: "mb-cli",
    scopes,
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: "ask-admin-session",
      issuedAt: now - age,
      expiresAt: now + 60_000,
    },
  };
}

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  // Another zone than UTC, so a day that starts by the session's clock shows.
  pool = new pg.Pool({
    connectionString: isolated.url("api_rw"),
    max: 10,
    options: "-c timezone=Pacific/Auckland",
  });
  auditPool = new pg.Pool({ connectionString: isolated.url("audit_writer") });
  for (const [id, roles] of [
    ["ask-admin", "{admin}"],
    ["ask-alex", "{analyst}"],
    ["ask-sam", "{analyst}"],
  ]) {
    await owner.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in)
       values ($1,$1,$1||'@example.com','dev',true)`,
      [id],
    );
    await owner.query(
      `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
       values ($1||'@example.com','dev',$2,'test',$1,now())`,
      [id, roles],
    );
    await owner.query(
      `insert into session(id,user_id,token,expires_at,updated_at)
       values ($1||'-session',$1,'synthetic-'||$1,now()+interval '1 day',now())`,
      [id],
    );
  }
  ledger = createAskLedger(pool);
  limits = createAskLimits({
    pool,
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    baseUrl: new URL("http://localhost:3000"),
    provider: "anthropic",
  });
});

afterAll(async () => {
  await Promise.all([pool.end(), owner.end(), auditPool.end()]);
  await isolated.close();
});

/** The limits a new project has, and nothing spent. */
beforeEach(async () => {
  await owner.query("delete from ask_in_search_use");
  await owner.query("delete from embedding_usage");
  await owner.query(
    "delete from ask_in_search_limit where person_id is not null",
  );
  await owner.query(
    `update ask_in_search_limit set micro_usd = case scope
       when 'project_day' then 1000000 when 'project_month' then 10000000
       else 2000000 end`,
  );
});

async function set(scope: string, microUsd: number | null) {
  await owner.query(
    "update ask_in_search_limit set micro_usd=$2 where scope=$1 and person_id is null",
    [scope, microUsd],
  );
}

const reserve = (who: Principal, holdMicroUsd: number) =>
  ledger.reserve({
    personId: who.id,
    provider: "anthropic",
    model: "claude-sonnet-5-6",
    holdMicroUsd,
    requestId: randomUUID(),
  });

async function held(who: Principal, holdMicroUsd: number) {
  const answer = await reserve(who, holdMicroUsd);
  if (!("useId" in answer)) throw new Error(`refused: ${answer.refused}`);
  return answer.useId;
}

/** A call that came back with no usage: settled, and its hold counts as spent. */
async function unknownCost(who: Principal, holdMicroUsd: number) {
  await ledger.settle(await held(who, holdMicroUsd), {
    costMicroUsd: null,
    outcome: "unavailable",
    durationMs: 20_000,
  });
}

/** Makes what a person holds older than a question can still be running. */
async function age(who: Principal, seconds: number) {
  await owner.query(
    "update ask_in_search_use set at = at - make_interval(secs => $2) where person_id=$1",
    [who.id, seconds],
  );
}

/** Spend that was, written as the owner so it can be at any time. */
async function spent(who: Principal, microUsd: number, at: string) {
  await owner.query(
    `insert into ask_in_search_use(at,person_id,provider,model,request_id,hold_micro_usd,cost_micro_usd,outcome)
     values (${at},$1,'anthropic','claude-sonnet-5-6',$2,$3,$3,'found')`,
    [who.id, randomUUID(), microUsd],
  );
}

async function rows() {
  const { rows } = await owner.query<{ cost: string | null; hold: string }>(
    "select cost_micro_usd::text as cost, hold_micro_usd::text as hold from ask_in_search_use order by at",
  );
  return rows;
}

it("starts with USD 1 a day, 10 a month and 2 a month for each person", async () => {
  await owner.query("delete from ask_in_search_limit");
  await owner.query(
    `insert into ask_in_search_limit(scope,micro_usd) values
     ('project_day',1000000),('project_month',10000000),('person_month',2000000)`,
  );
  await expect(limits.get(admin, randomUUID())).resolves.toMatchObject({
    project: {
      day: { limit_micro_usd: 1_000_000, spent_micro_usd: 0 },
      month: { limit_micro_usd: 10_000_000, spent_micro_usd: 0 },
    },
    person_month: { limit_micro_usd: 2_000_000 },
    people: [],
  });
});

it.each([
  ["project_month", 10_000_000],
  ["project_day", 1_000_000],
])(
  "lets no two calls at once pass the %s limit that one alone could not",
  async (scope, amount) => {
    for (const other of ["project_day", "project_month", "person_month"])
      await set(other, other === scope ? amount : null);
    // Eight people, since one person has one question in flight.
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, at) =>
        reserve(
          { ...alex, id: `ask-many-${String(at)}` },
          Math.ceil(amount / 3),
        ),
      ),
    );
    expect(answers.filter((answer) => "useId" in answer)).toHaveLength(2);
    expect(answers.filter((answer) => "refused" in answer)).toEqual(
      Array.from({ length: 6 }, () => ({ refused: scope })),
    );
    expect(await rows()).toHaveLength(2);
  },
);

it("lets a person have one question in flight, however many are asked at once", async () => {
  const answers = await Promise.all(
    Array.from({ length: 8 }, () => reserve(alex, 100)),
  );
  expect(answers.filter((answer) => "useId" in answer)).toHaveLength(1);
  expect(answers.filter((answer) => "refused" in answer)).toEqual(
    Array.from({ length: 7 }, () => ({ refused: "in_flight" })),
  );
  expect(await rows()).toHaveLength(1);
  await expect(reserve(sam, 100)).resolves.toHaveProperty("useId");

  const [first] = answers.flatMap((answer) =>
    "useId" in answer ? [answer.useId] : [],
  );
  await ledger.settle(first ?? "", {
    costMicroUsd: 90,
    outcome: "none",
    durationMs: 5,
  });
  await expect(reserve(alex, 100)).resolves.toHaveProperty("useId");
});

it("stops blocking a person when their question is older than its deadline", async () => {
  // The person's month is the limit under test; the project's day is smaller.
  await set("project_day", null);
  await held(alex, 1_900_000);
  await age(alex, 25);
  await expect(reserve(alex, 100)).resolves.toEqual({ refused: "in_flight" });
  await age(alex, 6);
  // A process that died: nobody waits for it, and its hold still counts.
  await expect(reserve(alex, 200_000)).resolves.toEqual({
    refused: "person_month",
  });
  await expect(reserve(alex, 100)).resolves.toHaveProperty("useId");
});

it("holds a person to their limit over several questions", async () => {
  await set("project_day", null);
  await unknownCost(alex, 1_500_000);
  await expect(reserve(alex, 500_001)).resolves.toEqual({
    refused: "person_month",
  });
  await expect(reserve(alex, 500_000)).resolves.toHaveProperty("useId");
});

it("takes a rating from the person who asked, once their question is settled", async () => {
  const use = await held(alex, 100);
  await expect(ledger.rate(use, alex.id, true)).resolves.toBe(false);
  await ledger.settle(use, {
    costMicroUsd: 90,
    outcome: "found",
    whole: true,
    durationMs: 5,
  });
  await expect(ledger.rate(use, sam.id, false)).resolves.toBe(false);
  await expect(ledger.rate(randomUUID(), alex.id, false)).resolves.toBe(false);
  const marked = async () => {
    const { rows } = await owner.query<{ marked_right: boolean | null }>(
      "select marked_right from ask_in_search_use where id=$1",
      [use],
    );
    return rows[0]?.marked_right;
  };
  await expect(marked()).resolves.toBeNull();
  await expect(ledger.rate(use, alex.id, true)).resolves.toBe(true);
  await expect(marked()).resolves.toBe(true);
  await expect(ledger.rate(use, alex.id, false)).resolves.toBe(true);
  await expect(marked()).resolves.toBe(false);
});

it("names the limit that lasts longest", async () => {
  await set("person_month", 0);
  await set("project_month", 0);
  await set("project_day", 0);
  await expect(reserve(alex, 1)).resolves.toEqual({ refused: "person_month" });
  await set("person_month", null);
  await expect(reserve(alex, 1)).resolves.toEqual({ refused: "project_month" });
  await set("project_month", null);
  await expect(reserve(alex, 1)).resolves.toEqual({ refused: "project_day" });
});

it("lets nothing through at 0 and anything through with no limit", async () => {
  await set("person_month", 0);
  await expect(reserve(alex, 1)).resolves.toEqual({ refused: "person_month" });
  for (const scope of ["project_day", "project_month", "person_month"])
    await set(scope, null);
  await expect(reserve(alex, 10_000_000_000)).resolves.toHaveProperty("useId");
  await expect(ledger.searchOpen()).resolves.toBe(true);
});

it("lets nothing through when a limit's row is gone", async () => {
  await owner.query(
    "delete from ask_in_search_limit where scope='project_month'",
  );
  await expect(reserve(alex, 1)).resolves.toEqual({ refused: "project_month" });
  await expect(ledger.searchOpen()).resolves.toBe(false);
  await owner.query(
    "insert into ask_in_search_limit(scope,micro_usd) values ('project_month',10000000)",
  );
});

it("starts a day and a month at 00:00 UTC", async () => {
  const since = async (at: string, unit: string) => {
    const { rows } = await pool.query<{ since: Date }>(
      "select public.ask_in_search_since($1,$2) as since",
      [at, unit],
    );
    return rows[0]?.since.toISOString();
  };
  await expect(since("2026-12-31T23:59:59.999Z", "day")).resolves.toBe(
    "2026-12-31T00:00:00.000Z",
  );
  await expect(since("2027-01-01T00:00:00Z", "day")).resolves.toBe(
    "2027-01-01T00:00:00.000Z",
  );
  await expect(since("2026-12-31T23:59:59.999Z", "month")).resolves.toBe(
    "2026-12-01T00:00:00.000Z",
  );
  await expect(since("2027-01-01T00:00:00Z", "month")).resolves.toBe(
    "2027-01-01T00:00:00.000Z",
  );
});

it("counts what was spent since 00:00 UTC against a day, and since the 1st against a month", async () => {
  const day =
    "public.ask_in_search_since(clock_timestamp(),'day') - interval '1 microsecond'";
  const month =
    "public.ask_in_search_since(clock_timestamp(),'month') - interval '1 microsecond'";
  await spent(alex, 900_000, day);
  await spent(alex, 1_900_000, month);
  await unknownCost(alex, 100_000);
  await spent(
    alex,
    900_000,
    "public.ask_in_search_since(clock_timestamp(),'day')",
  );
  await expect(reserve(alex, 100_000)).resolves.toEqual({
    refused: "project_day",
  });
});

it("keeps the hold of a call that never came back, or reported no usage", async () => {
  await held(alex, 700_000);
  await unknownCost(sam, 200_000);
  await expect(reserve(sam, 200_000)).resolves.toEqual({
    refused: "project_day",
  });
});

it("replaces the hold with the real cost once, and releases it at 0", async () => {
  const answered = await held(alex, 700_000);
  const done = {
    model: "claude-sonnet-5-6",
    usage: { input: 20, cache_write: 0, cache_read: 15_000, output: 90 },
    costMicroUsd: 2440,
    outcome: "found" as const,
    whole: true,
    durationMs: 900,
  };
  await ledger.settle(answered, done);
  await ledger.settle(answered, { ...done, costMicroUsd: 0 });
  const never = await held(alex, 700_000);
  await ledger.settle(never, {
    costMicroUsd: 0,
    outcome: "unavailable",
    durationMs: 5,
  });
  expect(await rows()).toEqual([
    { cost: "2440", hold: "700000" },
    { cost: "0", hold: "700000" },
  ]);
});

it("counts every search embedding against the project, and stops search at the limit", async () => {
  await expect(ledger.searchOpen()).resolves.toBe(true);
  await owner.query(
    `insert into embedding_usage(provider,model,tokens,cost_micro_usd,tokens_estimated,purpose,duration_ms,request_id)
     values ('openai','test',1,1000000,false,'query',1,$1)`,
    [randomUUID()],
  );
  await expect(ledger.searchOpen()).resolves.toBe(false);
  await expect(reserve(alex, 1)).resolves.toEqual({ refused: "project_day" });
});

it("shows a person only their own use", async () => {
  await held(alex, 300_000);
  await held(sam, 100);
  await expect(limits.ownUse(alex, randomUUID())).resolves.toMatchObject({
    limit_micro_usd: 2_000_000,
    spent_micro_usd: 300_000,
    questions: 1,
  });
  await expect(limits.get(alex, randomUUID())).rejects.toMatchObject({
    code: "ask_in_search.admin_required",
  });
});

it("changes a limit only for a person who manages access, signed in themselves or with limits:write", async () => {
  const before = await limits.get(admin, randomUUID());
  const change = { project_month_micro_usd: 25_000_000 };
  const scope = { code: "access.scope_required", field: "scope" };
  for (const [principal, refusal] of [
    [alex, { code: "ask_in_search.admin_required" }],
    [{ ...admin, kind: "service_account" }, {}],
    [{ ...admin, impersonation: { by: "someone-else" } }, {}],
    [cli(["metrics:read"]), scope],
    [cli(["metrics:read", "access:write"]), scope],
    // Longer than an hour is not the grant a person approves.
    [cli(["metrics:read", "limits:write"], 7_200_000), {}],
    // A connector: its token is not mb's.
    [
      { ...cli(["metrics:read", "limits:write"]), via: "mcp", client_id: "x" },
      {},
    ],
  ] as [Principal, object][]) {
    await expect(
      limits.set(principal, randomUUID(), change),
    ).rejects.toMatchObject({ status: 403, ...refusal });
  }
  await expect(limits.get(admin, randomUUID())).resolves.toEqual(before);
  await expect(
    limits.set(cli(["metrics:read", "limits:write"]), randomUUID(), change),
  ).resolves.toMatchObject({
    project: { month: { limit_micro_usd: 25_000_000 } },
  });
});

it("puts every change in the audit with the value before and after", async () => {
  const request = randomUUID();
  await limits.set(admin, request, {
    project_day_micro_usd: null,
    people: [{ email: "ASK-ALEX@example.com", month_micro_usd: 0 }],
  });
  await expect(reserve(alex, 1)).resolves.toEqual({ refused: "person_month" });
  await expect(reserve(sam, 1)).resolves.toHaveProperty("useId");
  const removal = randomUUID();
  await limits.set(admin, removal, {
    people: [{ email: "ask-alex@example.com", default: true }],
  });
  await expect(reserve(alex, 1)).resolves.toHaveProperty("useId");
  const { rows } = await owner.query<{
    request_id: string;
    principal_id: string;
    action: string;
    before: unknown;
    after: unknown;
  }>(
    `select request_id, principal_id, action, before, after from audit_event
     where request_id = any($1) order by at`,
    [[request, removal]],
  );
  const own = { scope: "person_month", person_id: "ask-alex" };
  expect(rows).toEqual([
    {
      request_id: request,
      principal_id: "ask-admin",
      action: "set_ask_limits",
      before: [
        { scope: "project_day", person_id: null, micro_usd: 1_000_000 },
        { ...own, absent: true },
      ],
      after: [
        { scope: "project_day", person_id: null, micro_usd: null },
        { ...own, micro_usd: 0 },
      ],
    },
    {
      request_id: removal,
      principal_id: "ask-admin",
      action: "set_ask_limits",
      before: [{ ...own, micro_usd: 0 }],
      after: [{ ...own, absent: true }],
    },
  ]);
});

it("refuses an amount outside 0 to USD 10,000, and a person it does not know", async () => {
  await expect(
    limits.set(admin, randomUUID(), {
      project_month_micro_usd: 10_000_000_001,
    }),
  ).rejects.toMatchObject({ code: "invalid_body", field: "micro_usd" });
  await expect(
    limits.set(admin, randomUUID(), { project_month_micro_usd: -1 }),
  ).rejects.toMatchObject({ code: "invalid_body" });
  await expect(
    limits.set(admin, randomUUID(), {
      people: [{ email: "nobody@example.com", month_micro_usd: 1 }],
    }),
  ).rejects.toMatchObject({
    code: "ask_in_search.person_unknown",
    field: "people.0.email",
  });
  await expect(limits.set(admin, randomUUID(), {})).rejects.toMatchObject({
    code: "invalid_body",
  });
});

it("lets the api read the two tables and write neither", async () => {
  for (const sql of [
    "update ask_in_search_limit set micro_usd=null",
    "delete from ask_in_search_limit",
    "update ask_in_search_use set cost_micro_usd=0",
    "delete from ask_in_search_use",
    "insert into ask_in_search_use(person_id,provider,model,request_id,hold_micro_usd) values ('x','anthropic','m',gen_random_uuid(),0)",
  ])
    await expect(pool.query(sql), sql).rejects.toMatchObject({ code: "42501" });
});

it("refuses a change from a session that has ended, whatever the caller says", async () => {
  await owner.query(
    "update session set expires_at=now()-interval '1 second' where id='ask-admin-session'",
  );
  try {
    const request = randomUUID();
    await expect(
      limits.set(admin, request, { project_month_micro_usd: 1 }),
    ).rejects.toMatchObject({ code: "ask_in_search.admin_required" });
    const { rows: recorded } = await owner.query(
      "select decision, reason from audit_event where request_id=$1 and decision='deny'",
      [request],
    );
    expect(recorded).toEqual([
      { decision: "deny", reason: "ask_in_search.admin_required" },
    ]);
  } finally {
    // A session lasts 24 hours at most from when it was made.
    await owner.query(
      "update session set expires_at=created_at+interval '1 day' where id='ask-admin-session'",
    );
  }
});

/**
 * An embedding's cost, written as the runner and the api write one: the index a
 * build makes names its run, a typed query its request.
 */
async function embedded(microUsd: number, purpose = "query") {
  const built =
    purpose === "document"
      ? (
          await owner.query<{ id: string }>(
            "insert into run (job, trigger, git_sha, status) values ('catalog', 'manual', 'test', 'running') returning id",
          )
        ).rows[0]?.id
      : null;
  await owner.query(
    `insert into embedding_usage(provider,model,tokens,cost_micro_usd,tokens_estimated,purpose,duration_ms,request_id,run_id)
     values ('openai','test',1,$1,false,$2,1,$3,$4)`,
    [microUsd, purpose, built === null ? randomUUID() : null, built],
  );
}

it("gives search's embeddings a fifth of a day and a month, and Ask AI the rest", async () => {
  // The index a build makes is counted, and is not search's share.
  await embedded(300_000, "document");
  await embedded(199_999);
  await expect(ledger.searchOpen()).resolves.toBe(true);
  await embedded(1);
  await expect(ledger.searchOpen()).resolves.toBe(false);
  await expect(reserve(alex, 500_000)).resolves.toHaveProperty("useId");
  await expect(limits.get(admin, randomUUID())).resolves.toMatchObject({
    project: {
      day: {
        search_spent_micro_usd: 200_000,
        search_limit_micro_usd: 200_000,
      },
      month: {
        search_spent_micro_usd: 200_000,
        search_limit_micro_usd: 2_000_000,
      },
    },
  });
  await set("project_day", null);
  await set("project_month", 1_000_000);
  await expect(ledger.searchOpen()).resolves.toBe(false);
});

it("holds nothing for a call inside a transaction that reads from before it", async () => {
  const client = await pool.connect();
  try {
    await client.query("begin isolation level repeatable read");
    await expect(
      client.query(
        "select * from public.ask_in_search_reserve('ask-alex','anthropic','m',1,gen_random_uuid())",
      ),
    ).rejects.toMatchObject({ code: "25000" });
  } finally {
    await client.query("rollback");
    client.release();
  }
});

it("lists a person with a limit of their own who has not asked", async () => {
  await limits.set(admin, randomUUID(), {
    people: [{ email: "ask-sam@example.com", month_micro_usd: 5_000_000 }],
  });
  await expect(limits.get(admin, randomUUID())).resolves.toMatchObject({
    people: [
      {
        email: "ask-sam@example.com",
        own_limit: true,
        limit_micro_usd: 5_000_000,
        spent_micro_usd: 0,
        questions: 0,
      },
    ],
  });
});

it("lets the jobs remove only what is older than 90 days, by the one function", async () => {
  await spent(alex, 1, "now() - interval '91 days'");
  await spent(alex, 2, "now() - interval '89 days'");
  const jobs = new pg.Pool({ connectionString: isolated.url("jobs_rw") });
  try {
    await expect(
      jobs.query("delete from ask_in_search_use"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      jobs.query("select public.ask_in_search_forget() as gone"),
    ).resolves.toMatchObject({ rows: [{ gone: "1" }] });
  } finally {
    await jobs.end();
  }
  expect(await rows()).toEqual([{ cost: "2", hold: "2" }]);
});
