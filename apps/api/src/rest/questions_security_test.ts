import { randomUUID } from "node:crypto";
import { sentence } from "@metrics-book/charts";
import pg from "pg";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BASE,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { logger } from "../../test/log-sink.js";
import { grantTimes } from "../../test/grant-times.js";
import { createApp } from "../app.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { askQuestion } from "../mcp/tools/ask-question.js";
import type { ToolContext, ToolServices } from "../mcp/result.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { ServiceError } from "../services/service-error.js";
import { DEFAULT_UI, type Ui } from "../services/ui.js";
import { clientLabel, createQuestions } from "../services/questions.js";
import { verifiedAnswersMatching } from "../services/question-visibility.js";
import { createSearchService } from "../services/search.js";

/*
 * Two datasets: `open` every viewer sees, and `secret` (domain:finance) only a
 * finance_viewer or admin sees. A question on a resource the caller cannot see
 * does not exist for them, for every read and write.
 */
const tag = randomUUID().replaceAll("-", "").slice(0, 10);
const open = `q_open_${tag}`;
const secret = `q_secret_${tag}`;
const owned = `${open}.net`;
const teamed = `${open}.orders`;
const hidden = `${secret}.cost`;
const TEAM = "qteam";
const page = `q${tag}/overview`;
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const audit = createAuditLog(auditPool, pool);
const questionDeps: Parameters<typeof createQuestions>[0] = {
  ui: DEFAULT_UI,
  teams: [TEAM, `ghost${tag}`, `qlate${tag}`],
  pool,
  audit,
  authorizer: createAuthorizer(cerbosUrl()),
  catalog: {
    names: () => [open, secret],
    attributes: (name) =>
      Promise.resolve(
        datasetAttributes(
          name === secret ? ["domain:finance"] : ["domain:sales"],
        ),
      ),
  },
  reports: new Map(),
  limiter: createRateLimiter(pool),
  linkPages: () => Promise.resolve([{ path: page, title: "Sales overview" }]),
  mayViewPage: (_who, path) => Promise.resolve(path === page),
};
const questions = createQuestions(questionDeps);
const built = build([]);
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "questions",
  questions,
  apiKeys: apiKeyRuntime(pool),
});

type Person = { cookie: string; principal: Principal; email: string };
async function person(roles: string[]): Promise<Person> {
  const cookie = await signIn(built, roles);
  const who = z
    .object({ id: z.string(), roles: z.array(z.string()) })
    .parse(
      await (
        await from(built.rest, "/api/v1/whoami", { headers: { cookie } })
      ).json(),
    );
  const { rows } = await migrator.query<{ email: string }>(
    'select email from "user" where id=$1',
    [who.id],
  );
  return {
    cookie,
    email: rows[0]?.email ?? "",
    principal: {
      kind: "person",
      id: who.id,
      roles: who.roles,
      attributes: {},
      via: "browser",
      client_id: null,
    },
  };
}
const send = (
  path: string,
  method = "GET",
  cookie?: string,
  body?: object,
  origin = BASE,
) =>
  from(app, `/api/v1${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      origin,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const questionBody = z.object({
  id: z.uuid(),
  status: z.string(),
  routed_to: z.object({ kind: z.string(), label: z.string() }),
  routing_reason: z.string(),
  asked_via: z.string(),
  asked_client: z.string().nullable(),
  docs_state: z.string(),
  answers: z.array(z.object({ id: z.uuid(), verified: z.boolean() })),
  permissions: z.record(z.string(), z.boolean()),
});
async function ask(
  who: Person,
  resource_kind: string,
  resource_key: string,
  title = `Why ${tag}?`,
) {
  const response = await send("/questions", "POST", who.cookie, {
    resource_kind,
    resource_key,
    title,
  });
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return questionBody.parse(body);
}
async function refused(work: Promise<unknown>) {
  const error = await work.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(ServiceError);
  return error as ServiceError;
}
async function auditRows(resourceId: string) {
  const { rows } = await migrator.query<{
    action: string;
    decision: string;
    resource_kind: string;
  }>(
    "select action,decision,resource_kind from audit_event where resource_id=$1 order by id",
    [resourceId],
  );
  return rows;
}

let owner: Person;
let viewer: Person;
let other: Person;
let finance: Person;
let teamMember: Person;
let admin: Person;
beforeAll(async () => {
  [owner, viewer, other, finance, teamMember, admin] = await Promise.all([
    person(["viewer"]),
    person(["viewer"]),
    person(["viewer"]),
    person(["finance_viewer"]),
    person(["viewer", TEAM]),
    person(["admin"]),
  ]);
  const node = (
    id: string,
    kind: string,
    name: string,
    dataset: string,
    attrs: object,
    label?: string,
  ) =>
    migrator.query(
      "insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values($1,$2,'semantic',$3,$4,$5,array[$5],$6::jsonb)",
      [id, kind, name, label ?? null, dataset, JSON.stringify(attrs)],
    );
  await node(`dataset:${open}`, "dataset", open, open, {
    tags: [`owner:${TEAM}`],
  });
  await node(`dataset:${secret}`, "dataset", secret, secret, { tags: [] });
  await node(
    `metric:${owned}`,
    "metric",
    "net",
    open,
    { tags: [`owner:${TEAM}`] },
    "Net sales",
  );
  await node(
    `metric:${teamed}`,
    "metric",
    "orders",
    open,
    { tags: [`owner:${TEAM}`] },
    "Orders",
  );
  await node(
    `metric:${hidden}`,
    "metric",
    "cost",
    secret,
    { tags: [] },
    "Cost",
  );
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,lower($2),'test')",
    [owned, owner.email],
  );
}, 120_000);
afterAll(async () => {
  await migrator.query(
    "delete from question where resource_key like $1 or resource_key=$2",
    [`q\\_%${tag}%`, page],
  );
  await migrator.query("delete from metric_owner where metric_key=$1", [owned]);
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [
      `dataset:${open}`,
      `dataset:${secret}`,
      `metric:${owned}`,
      `metric:${teamed}`,
      `metric:${hidden}`,
    ],
  ]);
  await migrator.query("delete from oauth_client where client_id=$1", [
    `q-client-${tag}`,
  ]);
  await Promise.all([auditPool.end(), jobs.end()]);
});

it("requires a credential on every question route and refuses cross-site writes", async () => {
  const id = randomUUID();
  const routes: [string, string][] = [
    ["/questions", "GET"],
    ["/questions", "POST"],
    ["/questions/docs", "GET"],
    ["/questions/summary", "GET"],
    ["/questions/answers", "GET"],
    [`/questions/${id}`, "GET"],
    [`/questions/${id}`, "PATCH"],
    [`/questions/${id}`, "DELETE"],
    [`/questions/${id}/answers`, "POST"],
    [`/questions/${id}/docs`, "POST"],
    [`/questions/${id}/docs/close`, "POST"],
    [`/answers/${id}`, "PATCH"],
    [`/answers/${id}`, "DELETE"],
    [`/answers/${id}/verify`, "POST"],
    [`/answers/${id}/verify`, "DELETE"],
  ];
  for (const [path, method] of routes)
    expect(
      (await send(path, method, undefined, method === "GET" ? undefined : {}))
        .status,
      `${method} ${path}`,
    ).toBe(401);
  for (const [path, method] of routes.filter(([, method]) => method !== "GET"))
    expect(
      (await send(path, method, viewer.cookie, {}, "https://attacker.example"))
        .status,
      `${method} ${path}`,
    ).toBe(403);
});

it("routes to the business owner, then the owning team, then the admins, and says why", async () => {
  const toOwner = await ask(viewer, "metric", owned);
  expect(toOwner.routed_to).toMatchObject({ kind: "person" });
  expect(toOwner.routing_reason).toMatch(
    /^Sent to .+, the business owner of Net sales\.$/u,
  );
  const toTeam = await ask(viewer, "metric", teamed);
  expect(toTeam.routed_to).toEqual({ kind: "team", label: TEAM });
  expect(toTeam.routing_reason).toBe(
    `Sent to the ${sentence(TEAM)} team, which owns Orders.`,
  );
  expect((await ask(viewer, "dataset", open)).routed_to).toEqual({
    kind: "team",
    label: TEAM,
  });
  const toAdmins = await ask(finance, "dataset", secret);
  expect(toAdmins.routed_to).toEqual({ kind: "admins", label: "the admins" });
  expect(toAdmins.routing_reason).toBe(
    `Sent to the admins, because ${secret} has no business owner who has signed in and no owner tag naming a team that exists.`,
  );
  expect((await ask(viewer, "page", page)).routing_reason).toBe(
    "Sent to the admins, because Sales overview has no business owner who has signed in and no owner tag naming a team that exists.",
  );
  const { rows } = await migrator.query<{
    assignee_kind: string;
    assignee: string | null;
    asked_via: string;
  }>("select assignee_kind,assignee,asked_via from question where id=$1", [
    toOwner.id,
  ]);
  expect(rows[0]).toEqual({
    assignee_kind: "person",
    assignee: owner.principal.id,
    asked_via: "web",
  });
  // The owner finds it under For you; another viewer does not.
  const forOwner = await send("/questions?view=for_me", "GET", owner.cookie);
  const listed = z
    .object({ questions: z.array(z.object({ id: z.string() })) })
    .parse(await forOwner.json());
  expect(listed.questions.map(({ id }) => id)).toContain(toOwner.id);
  const forOther = z
    .object({ questions: z.array(z.object({ id: z.string() })) })
    .parse(
      await (await send("/questions?view=for_me", "GET", other.cookie)).json(),
    );
  expect(forOther.questions.map(({ id }) => id)).not.toContain(toOwner.id);
});

it("counts and lists For you only the person's own open questions, on resources they can still see", async () => {
  const counts = z.object({
    for_me_open: z.number(),
    asked_by_me_open: z.number(),
  });
  const summary = async (who: Person) => {
    const response = await send("/questions/summary", "GET", who.cookie);
    expect(response.status).toBe(200);
    return counts.parse(await response.json());
  };
  const forMe = async (who: Person) =>
    z
      .object({ questions: z.array(z.object({ id: z.string() })) })
      .parse(
        await (
          await send("/questions?view=for_me&limit=100", "GET", who.cookie)
        ).json(),
      )
      .questions.map(({ id }) => id);
  // Its own asker, so the shared viewer's hourly question budget is unchanged.
  const asker = await person(["viewer"]);
  const ownerBefore = await summary(owner);
  const otherBefore = await summary(other);
  const askerBefore = await summary(asker);
  // Routed to the metric's owner, asked by a viewer.
  await ask(asker, "metric", owned);
  expect(await summary(owner)).toEqual({
    ...ownerBefore,
    for_me_open: ownerBefore.for_me_open + 1,
  });
  expect(await summary(asker)).toEqual({
    ...askerBefore,
    asked_by_me_open: askerBefore.asked_by_me_open + 1,
  });
  expect(await summary(other)).toEqual(otherBefore);
  // Routed to and asked by a person who cannot see its metric, as after a
  // role change: neither count nor the For you list shows it.
  const { rows } = await migrator.query<{ id: string }>(
    `insert into question(resource_kind,resource_key,title,asked_via,assignee_kind,assignee,asked_by)
     values('metric',$1,$2,'web','person',$3,$3) returning id`,
    [hidden, `Hidden ${tag}?`, other.principal.id],
  );
  expect(await summary(other)).toEqual(otherBefore);
  expect(await forMe(other)).not.toContain(rows[0]?.id);
});

it("answers a question on a resource the caller cannot see exactly like a missing one", async () => {
  const onHidden = await ask(finance, "metric", hidden);
  const answered = await send(
    `/questions/${onHidden.id}/answers`,
    "POST",
    finance.cookie,
    { body: "It is the landed cost." },
  );
  expect(answered.status).toBe(200);
  const answerId =
    questionBody.parse(await answered.json()).answers[0]?.id ?? "";

  const missing = randomUUID();
  const pairs: [string, string, object?][] = [
    [`/questions/${onHidden.id}`, "GET"],
    [`/questions/${onHidden.id}/answers`, "POST", { body: "A guess." }],
    [`/questions/${onHidden.id}`, "PATCH", { title: "Changed" }],
    [`/questions/${onHidden.id}/docs`, "POST"],
  ];
  for (const [path, method, body] of pairs) {
    const hiddenResponse = await send(path, method, viewer.cookie, body);
    const missingResponse = await send(
      path.replace(onHidden.id, missing),
      method,
      viewer.cookie,
      body,
    );
    expect(hiddenResponse.status, `${method} ${path}`).toBe(404);
    expect(await hiddenResponse.text()).toBe(await missingResponse.text());
  }
  for (const method of ["POST", "DELETE"]) {
    const hiddenResponse = await send(
      `/answers/${answerId}/verify`,
      method,
      viewer.cookie,
    );
    const missingResponse = await send(
      `/answers/${missing}/verify`,
      method,
      viewer.cookie,
    );
    expect(hiddenResponse.status).toBe(404);
    expect(await hiddenResponse.text()).toBe(await missingResponse.text());
  }
  // Admins delete, but not what they cannot see either: here they can.
  const list = z
    .object({ questions: z.array(z.object({ id: z.string() })) })
    .parse(
      await (
        await send("/questions?view=all&limit=100", "GET", viewer.cookie)
      ).json(),
    );
  expect(list.questions.map(({ id }) => id)).not.toContain(onHidden.id);
  expect(
    (
      await send(
        `/questions/summary?resource_kind=metric&resource_key=${hidden}`,
        "GET",
        viewer.cookie,
      )
    ).status,
  ).toBe(404);
  // Asking about it is refused the same way as asking about nothing.
  const askHidden = await send("/questions", "POST", viewer.cookie, {
    resource_kind: "metric",
    resource_key: hidden,
    title: "Why?",
  });
  const askNothing = await send("/questions", "POST", viewer.cookie, {
    resource_kind: "metric",
    resource_key: `${open}.nothing`,
    title: "Why?",
  });
  expect(askHidden.status).toBe(404);
  expect(await askHidden.text()).toBe(await askNothing.text());
  // Verified answers in search follow the same rule. The asker answered
  // their own question, so an admin, the assignee here, verifies it.
  const selfVerified = await send(
    `/answers/${answerId}/verify`,
    "POST",
    finance.cookie,
  );
  expect(selfVerified.status).toBe(403);
  expect(
    z.object({ error: z.string() }).parse(await selfVerified.json()).error,
  ).toBe("questions.self_verify");
  expect(
    (await send(`/answers/${answerId}/verify`, "POST", admin.cookie)).status,
  ).toBe(200);
  const word = `landed${tag}`;
  await migrator.query("update answer set body=$2 where id=$1", [
    answerId,
    `It is the ${word} cost.`,
  ]);
  expect(
    await verifiedAnswersMatching(pool, finance.principal, word, {
      datasets: [open],
      reports: [],
    }),
  ).toEqual([]);
  expect(
    (
      await verifiedAnswersMatching(pool, finance.principal, word, {
        datasets: [open, secret],
        reports: [],
      })
    ).map(({ question_id, source }) => [question_id, source]),
  ).toEqual([[onHidden.id, "people"]]);
  // get_metric adds them only after the catalog allowed the metric; a visitor gets none.
  expect(
    (await questions.verifiedOnMetric(finance.principal, hidden)).map(
      ({ question_id }) => question_id,
    ),
  ).toEqual([onHidden.id]);
  expect(
    await questions.verifiedOnMetric(
      { ...finance.principal, kind: "anonymous", id: "anonymous" },
      hidden,
    ),
  ).toEqual([]);
  // And so does the search service people and agents call. It needs a passed
  // catalog sync, which this session adds and rolls back.
  const session = await migrator.connect();
  await session.query("begin");
  await session.query(
    "insert into catalog_sync (git_sha, status, finished_at) values ($1, 'passed', now())",
    ["0".repeat(40)],
  );
  const run = <R extends pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ) =>
    text.startsWith("begin")
      ? session.query<R>("savepoint search")
      : text === "rollback"
        ? session.query<R>("rollback to savepoint search")
        : session.query<R>(text, values);
  const search = createSearchService({
    pool: {
      // Only an embedding bill uses it; this search embeds nothing.
      query: pool.query.bind(pool),
      connect: () => Promise.resolve({ query: run, release: () => undefined }),
    },
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: {
      names: () => [open, secret],
      attributes: (name) =>
        Promise.resolve(
          datasetAttributes(
            name === secret ? ["domain:finance"] : ["domain:sales"],
          ),
        ),
    },
    reports: { names: () => [], attributes: () => Promise.resolve(null) },
    audit,
    limiter: createRateLimiter(pool),
    embedder: null,
  });
  const found = async (who: Principal) =>
    ((await search.search(who, { query: word })).answers ?? []).map(
      ({ question_id }) => question_id,
    );
  try {
    expect(await found(viewer.principal)).toEqual([]);
    expect(await found(finance.principal)).toEqual([onHidden.id]);
    // Only the search that found nothing counts as a miss: a matched
    // verified answer is a hit.
    const misses = await migrator.query<{ count: number }>(
      "select coalesce(sum(count),0)::int as count from search_miss where query=$1",
      [word],
    );
    expect(misses.rows[0]?.count).toBe(1);
  } finally {
    await session.query("rollback");
    session.release();
  }
});

it("lets the assignee, the asker or an admin verify, authors edit and admins delete", async () => {
  const question = await ask(viewer, "metric", teamed);
  const withAnswer = questionBody.parse(
    await (
      await send(`/questions/${question.id}/answers`, "POST", other.cookie, {
        body: "Orders count paid orders.",
      })
    ).json(),
  );
  const answerId = withAnswer.answers[0]?.id ?? "";
  expect(withAnswer.status).toBe("answered");
  // Another viewer may answer but not verify.
  expect(
    (await send(`/answers/${answerId}/verify`, "POST", other.cookie)).status,
  ).toBe(403);
  for (const who of [teamMember, viewer, admin]) {
    const verified = await send(
      `/answers/${answerId}/verify`,
      "POST",
      who.cookie,
    );
    expect(verified.status).toBe(200);
    expect(questionBody.parse(await verified.json()).status).toBe("verified");
    expect(
      (await send(`/answers/${answerId}/verify`, "DELETE", who.cookie)).status,
    ).toBe(200);
  }
  // Authors edit their own text only.
  expect(
    (
      await send(`/questions/${question.id}`, "PATCH", other.cookie, {
        title: "Taken over",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await send(`/questions/${question.id}`, "PATCH", viewer.cookie, {
        title: "Do orders count refunds?",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await send(`/answers/${answerId}`, "PATCH", viewer.cookie, {
        body: "Mine now",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await send(`/answers/${answerId}`, "PATCH", other.cookie, {
        body: "Orders count paid orders only.",
      })
    ).status,
  ).toBe(200);
  // The docs gap needs a verified answer and a steward.
  expect(
    (await send(`/questions/${question.id}/docs`, "POST", viewer.cookie))
      .status,
  ).toBe(409);
  await send(`/answers/${answerId}/verify`, "POST", viewer.cookie);
  expect(
    (await send(`/questions/${question.id}/docs`, "POST", other.cookie)).status,
  ).toBe(403);
  expect(
    (await send(`/questions/${question.id}/docs`, "POST", viewer.cookie))
      .status,
  ).toBe(200);
  const gaps = z
    .object({
      gaps: z.array(
        z.object({
          question_id: z.string(),
          trailer: z.string(),
          answer: z.string(),
        }),
      ),
    })
    .parse(await (await send("/questions/docs", "GET", other.cookie)).json());
  expect(
    gaps.gaps.find(({ question_id }) => question_id === question.id),
  ).toMatchObject({
    trailer: `Answers-question: ${question.id}`,
    answer: "Orders count paid orders only.",
  });
  const closed = await send(
    `/questions/${question.id}/docs/close`,
    "POST",
    teamMember.cookie,
  );
  expect(questionBody.parse(await closed.json()).docs_state).toBe("closed");
  // Only admins delete.
  expect(
    (await send(`/answers/${answerId}`, "DELETE", other.cookie)).status,
  ).toBe(403);
  expect(
    (await send(`/questions/${question.id}`, "DELETE", viewer.cookie)).status,
  ).toBe(403);
  expect(
    (await send(`/answers/${answerId}`, "DELETE", admin.cookie)).status,
  ).toBe(200);
  expect(
    (await send(`/questions/${question.id}`, "DELETE", admin.cookie)).status,
  ).toBe(200);
  expect(
    (await send(`/questions/${question.id}`, "GET", admin.cookie)).status,
  ).toBe(404);
});

it("refuses every write during impersonation and from a service account", async () => {
  const question = await ask(viewer, "dataset", open);
  const impersonating: Principal = {
    ...viewer.principal,
    impersonation: {
      id: randomUUID(),
      actor_person_id: admin.principal.id,
      actor_session_id: randomUUID(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  };
  const service: Principal = {
    kind: "service_account",
    id: "reporter",
    roles: ["viewer"],
    attributes: {},
    via: "api",
    client_id: "sa:reporter",
  };
  const input = {
    resource_kind: "dataset",
    resource_key: open,
    title: "Who owns this?",
  } as const;
  const writes = (who: Principal) => [
    () => questions.create(who, randomUUID(), input),
    () => questions.ask(who, randomUUID(), input),
    () =>
      questions.answer(who, randomUUID(), { id: question.id }, "An answer."),
    () =>
      questions.edit(
        who,
        randomUUID(),
        { id: question.id },
        { title: "Changed" },
      ),
    () => questions.docs(who, randomUUID(), { id: question.id }, false),
  ];
  for (const work of writes(impersonating))
    expect((await refused(work())).code).toBe("access.impersonation_read_only");
  for (const work of writes(service))
    expect((await refused(work())).code).toBe("questions.person_required");
  // A service account still reads what its roles see.
  expect(
    (await questions.get(service, randomUUID(), { id: question.id }))
      .permissions.can_answer,
  ).toBe(false);
});

it("links a question's resource to our screen, the project's template or nothing", async () => {
  const viewer = await person(["viewer"]);
  const asked = await ask(viewer, "page", page);
  const resourceWith = async (ui: Ui) =>
    (
      await createQuestions({ ...questionDeps, ui }).get(
        viewer.principal,
        randomUUID(),
        { id: asked.id },
      )
    ).resource;
  const target = { kind: "page", key: { path: page } };
  expect(await resourceWith(DEFAULT_UI)).toMatchObject({
    href: `/pages/${page}`,
    link_target: target,
  });
  const off = { ...DEFAULT_UI, sections: { off: ["pages" as const] } };
  expect(
    await resourceWith({
      ...off,
      links: { page: "https://app.example.com/p/{path}" },
    }),
  ).toMatchObject({
    href: `https://app.example.com/p/${page}`,
    link_target: target,
  });
  expect(await resourceWith(off)).toMatchObject({
    href: null,
    link_target: target,
  });
});

it("files an MCP question for the signed-in person, names the agent, and rate limits it", async () => {
  const asker = await person(["viewer"]);
  await migrator.query(
    `insert into oauth_client (id, client_id, name, redirect_uris, token_endpoint_auth_method, application_type,
       grant_types, scopes, disabled, skip_consent, created_at, updated_at)
     values ($1, $1, $2, '{}', 'none', 'native', '{}', '{}', false, false, now(), now())`,
    [`q-client-${tag}`, "Claude\u0007  Desktop"],
  );
  const principal: Principal = {
    ...asker.principal,
    via: "mcp",
    client_id: `q-client-${tag}`,
    scopes: ["metrics:read", "questions:write"],
  };
  const server = new McpServer({ name: "questions", version: "1" });
  const services: Pick<ToolServices, "questions"> = { questions };
  const context: ToolContext = {
    services: services as ToolServices,
    tools: new Map(),
    principal,
    logger,
    requestId: randomUUID(),
  };
  askQuestion(server, context);
  const tool = context.tools.get("ask_question");
  if (!tool) throw new Error("ask_question is not registered");
  // A read-only token is refused and files nothing.
  const readOnly: ToolContext = {
    ...context,
    tools: new Map(),
    principal: { ...principal, scopes: ["metrics:read"] },
  };
  askQuestion(
    new McpServer({ name: "questions-read-only", version: "1" }),
    readOnly,
  );
  const withoutScope = await readOnly.tools.get("ask_question")?.({
    resource_kind: "dataset",
    resource_key: open,
    title: "Asked without consent",
  });
  expect(withoutScope?.structuredContent).toMatchObject({
    code: "questions.scope_required",
    field: "scope",
    suggestion: expect.stringContaining("questions:write") as string,
  });
  const unconsented = await migrator.query(
    "select 1 from question where asked_by=$1",
    [asker.principal.id],
  );
  expect(unconsented.rowCount).toBe(0);
  const asked = await tool({
    resource_kind: "dataset",
    resource_key: open,
    title: "What does a row mean?",
  });
  expect(asked.isError).toBeUndefined();
  const filed = questionBody.parse(asked.structuredContent);
  expect(filed).toMatchObject({
    asked_via: "mcp",
    asked_client: "Claude Desktop",
  });
  const { rows } = await migrator.query<{ asked_by: string }>(
    "select asked_by from question where id=$1",
    [filed.id],
  );
  expect(rows[0]?.asked_by).toBe(asker.principal.id);
  // A service account has no person to ask for.
  const serviceContext: ToolContext = {
    ...context,
    tools: new Map(),
    principal: {
      kind: "service_account",
      id: "agent",
      roles: ["viewer"],
      attributes: {},
      via: "mcp",
      client_id: "sa:agent",
    },
  };
  askQuestion(
    new McpServer({ name: "questions-service", version: "1" }),
    serviceContext,
  );
  const refusedTool = await serviceContext.tools.get("ask_question")?.({
    resource_kind: "dataset",
    resource_key: open,
    title: "x",
  });
  expect(refusedTool?.structuredContent).toMatchObject({
    code: "questions.person_required",
  });
  // Ten an hour: the eleventh is refused and files nothing.
  for (let count = 2; count <= 10; count += 1)
    expect(
      (
        await tool({
          resource_kind: "dataset",
          resource_key: open,
          title: `Number ${String(count)}`,
        })
      ).isError,
    ).toBeUndefined();
  const eleventh = await tool({
    resource_kind: "dataset",
    resource_key: open,
    title: "Number 11",
  });
  expect(eleventh.structuredContent).toMatchObject({
    code: "questions.rate_limited",
    value: 10,
  });
  const counted = await migrator.query<{ count: number }>(
    "select count(*)::int as count from question where asked_by=$1",
    [asker.principal.id],
  );
  expect(counted.rows[0]?.count).toBe(10);
  expect(clientLabel(" ‮ ")).toBeNull();
  expect(clientLabel("x".repeat(100))).toHaveLength(80);
});

it("files an MCP question for a connector whose browser session has ended", async () => {
  const asker = await person(["viewer"]);
  // Signed out everywhere in the browser: no session row is left.
  await migrator.query("delete from session where user_id=$1", [
    asker.principal.id,
  ]);
  const client = `q-connector-${tag}`;
  await migrator.query(
    `insert into oauth_client (id, client_id, name, redirect_uris, token_endpoint_auth_method, application_type,
       grant_types, scopes, disabled, skip_consent, created_at, updated_at)
     values ($1, $1, 'Claude', '{}', 'none', 'native', '{}', '{}', false, false, now(), now())`,
    [client],
  );
  const context: ToolContext = {
    services: { questions } as Pick<ToolServices, "questions"> as ToolServices,
    tools: new Map(),
    // As authenticate makes it from a refreshed token that names no session.
    principal: {
      ...asker.principal,
      via: "mcp",
      client_id: client,
      scopes: ["metrics:read", "questions:write"],
      connection: {
        kind: "oauth",
        id: client,
        sessionId: null,
        ...grantTimes(3_600_000),
      },
    },
    logger,
    requestId: randomUUID(),
  };
  askQuestion(
    new McpServer({ name: "questions-connector", version: "1" }),
    context,
  );
  const asked = await context.tools.get("ask_question")?.({
    resource_kind: "dataset",
    resource_key: open,
    title: "Asked after the browser signed out",
  });
  expect(
    asked?.isError,
    JSON.stringify(asked?.structuredContent),
  ).toBeUndefined();
  const filed = questionBody.parse(asked?.structuredContent);
  expect(filed).toMatchObject({ asked_via: "mcp", asked_client: "Claude" });
});

it("audits each write with its change, and a refused write leaves a deny row and no change", async () => {
  const question = await ask(viewer, "dataset", open);
  expect(await auditRows(question.id)).toEqual([
    { action: "create", decision: "allow", resource_kind: "question" },
  ]);
  const before = await migrator.query<{ count: number }>(
    "select count(*)::int as count from question where asked_by=$1",
    [viewer.principal.id],
  );
  const requestId = randomUUID();
  const error = await refused(
    questions.create(viewer.principal, requestId, {
      resource_kind: "dataset",
      resource_key: open,
      title: "x".repeat(201),
    }),
  );
  expect(error).toMatchObject({ code: "invalid_body", field: "title" });
  const after = await migrator.query<{ count: number }>(
    "select count(*)::int as count from question where asked_by=$1",
    [viewer.principal.id],
  );
  expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
  const { rows } = await migrator.query<{ decision: string; status: string }>(
    "select decision,status from audit_event where request_id=$1",
    [requestId],
  );
  expect(rows).toEqual([{ decision: "deny", status: "invalid_body" }]);
  // A failing audit write keeps the change from landing.
  const broken = createQuestions({
    teams: [TEAM],
    ui: DEFAULT_UI,
    pool,
    audit: { record: () => Promise.reject(new Error("audit down")) },
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: {
      names: () => [open],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
    reports: new Map(),
    limiter: createRateLimiter(pool),
    mayViewPage: () => Promise.resolve(false),
  });
  expect(
    (
      await refused(
        broken.answer(
          viewer.principal,
          randomUUID(),
          { id: question.id },
          "Lost.",
        ),
      )
    ).code,
  ).toBe("unavailable");
  const answers = await migrator.query(
    "select 1 from answer where question_id=$1",
    [question.id],
  );
  expect(answers.rowCount).toBe(0);
});

it("lets jobs_rw alone close requested docs gaps by commit, with an audit row each", async () => {
  const question = await ask(viewer, "dataset", open);
  const answered = questionBody.parse(
    await (
      await send(`/questions/${question.id}/answers`, "POST", other.cookie, {
        body: "One row per order.",
      })
    ).json(),
  );
  expect(
    (
      await send(
        `/answers/${answered.answers[0]?.id ?? ""}/verify`,
        "POST",
        viewer.cookie,
      )
    ).status,
  ).toBe(200);
  expect(
    (await send(`/questions/${question.id}/docs`, "POST", viewer.cookie))
      .status,
  ).toBe(200);
  const call = "select question_docs_close_by_commit($1::uuid[], $2) as closed";
  await expect(
    pool.query(call, [[question.id], "abc1234"]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    jobs.query(call, [[question.id], "not-a-sha"]),
  ).rejects.toMatchObject({
    constraint: "question_docs_closed_by_check",
  });
  const { rows } = await jobs.query<{ closed: number }>(call, [
    [question.id, randomUUID()],
    "abc1234",
  ]);
  expect(rows[0]?.closed).toBe(1);
  expect(
    (await jobs.query<{ closed: number }>(call, [[question.id], "abc1234"]))
      .rows[0]?.closed,
  ).toBe(0);
  const state = await migrator.query<{
    docs_state: string;
    docs_closed_by: string;
  }>("select docs_state,docs_closed_by from question where id=$1", [
    question.id,
  ]);
  expect(state.rows[0]).toEqual({
    docs_state: "closed",
    docs_closed_by: "commit:abc1234",
  });
  expect(
    (await auditRows(question.id)).filter(
      ({ action }) => action === "docs_close",
    ),
  ).toEqual([
    { action: "docs_close", decision: "allow", resource_kind: "question" },
  ]);
  await expect(
    jobs.query("select * from question limit 1"),
  ).rejects.toMatchObject({ code: "42501" });
});

it("drops a verification when its answer or question is edited, everywhere it showed", async () => {
  const word = `refunds${tag}`;
  const question = await ask(
    viewer,
    "metric",
    teamed,
    `Do orders hold ${word}?`,
  );
  const answered = questionBody.parse(
    await (
      await send(`/questions/${question.id}/answers`, "POST", other.cookie, {
        body: `Orders exclude ${word}.`,
      })
    ).json(),
  );
  const answerId = answered.answers[0]?.id ?? "";
  const verify = async () => {
    const verified = await send(
      `/answers/${answerId}/verify`,
      "POST",
      viewer.cookie,
    );
    expect(verified.status).toBe(200);
    expect(questionBody.parse(await verified.json()).status).toBe("verified");
  };
  await verify();
  expect(
    (await send(`/questions/${question.id}/docs`, "POST", viewer.cookie))
      .status,
  ).toBe(200);
  const shown = async () => {
    const onMetric = (
      await questions.verifiedOnMetric(viewer.principal, teamed)
    ).filter(({ question_id }) => question_id === question.id);
    const searched = await verifiedAnswersMatching(
      pool,
      viewer.principal,
      word,
      {
        datasets: [open],
        reports: [],
      },
    );
    const gaps = z
      .object({ gaps: z.array(z.object({ question_id: z.string() })) })
      .parse(await (await send("/questions/docs", "GET", viewer.cookie)).json())
      .gaps.filter(({ question_id }) => question_id === question.id);
    const listed = z
      .object({
        answers: z.array(
          z.object({
            question_id: z.string(),
            edited_at: z.string().nullable(),
          }),
        ),
      })
      .parse(
        await (
          await send(
            `/questions/answers?resource_kind=metric&resource_key=${teamed}`,
            "GET",
            viewer.cookie,
          )
        ).json(),
      )
      .answers.filter(({ question_id }) => question_id === question.id);
    return { onMetric, searched, gaps, listed };
  };
  const before = await shown();
  expect(before.onMetric).toHaveLength(1);
  expect(before.searched.map(({ question_id }) => question_id)).toEqual([
    question.id,
  ]);
  expect(before.gaps).toHaveLength(1);
  expect(before.listed).toEqual([
    { question_id: question.id, edited_at: null },
  ]);

  // The author edits the verified answer: the same statement drops the verification.
  const edited = await send(`/answers/${answerId}`, "PATCH", other.cookie, {
    body: `Orders exclude ${word} and returns.`,
  });
  expect(edited.status).toBe(200);
  const afterEdit = questionBody.parse(await edited.json());
  expect(afterEdit.status).toBe("answered");
  expect(afterEdit.docs_state).toBe("none");
  expect(await shown()).toEqual({
    onMetric: [],
    searched: [],
    gaps: [],
    listed: [],
  });

  // Verified again, it shows when it was edited.
  await verify();
  const again = await shown();
  expect(again.onMetric[0]?.edited_at).toEqual(expect.any(String));
  expect(again.listed[0]?.edited_at).toEqual(expect.any(String));

  // The asker rewords the question: the answer answered the old wording.
  const reworded = await send(
    `/questions/${question.id}`,
    "PATCH",
    viewer.cookie,
    {
      title: `Do orders hold ${word} at all?`,
    },
  );
  expect(reworded.status).toBe(200);
  expect(questionBody.parse(await reworded.json()).status).toBe("answered");
  expect((await shown()).onMetric).toEqual([]);
});

it("lets the assignee or an admin verify their own answer, but not the asker", async () => {
  // A fresh asker each: one person may ask 10 questions an hour.
  const asker = await person(["viewer"]);
  const question = await ask(asker, "metric", teamed);
  const own = async (who: Person) =>
    questionBody
      .parse(
        await (
          await send(`/questions/${question.id}/answers`, "POST", who.cookie, {
            body: `An answer by ${who.email}.`,
          })
        ).json(),
      )
      .answers.at(-1)?.id ?? "";
  const askers = await own(asker);
  const refused = await send(`/answers/${askers}/verify`, "POST", asker.cookie);
  expect(refused.status).toBe(403);
  expect(
    z
      .object({ error: z.string(), suggestion: z.string() })
      .parse(await refused.json()),
  ).toMatchObject({ error: "questions.self_verify" });
  const read = z
    .object({
      answers: z.array(z.object({ id: z.string(), can_verify: z.boolean() })),
    })
    .parse(
      await (
        await send(`/questions/${question.id}`, "GET", asker.cookie)
      ).json(),
    );
  expect(read.answers.find(({ id }) => id === askers)?.can_verify).toBe(false);
  for (const who of [teamMember, admin]) {
    const answer = await own(who);
    expect(
      (await send(`/answers/${answer}/verify`, "POST", who.cookie)).status,
    ).toBe(200);
  }
});

it("returns a requested docs gap to none when its answer loses verification or is deleted", async () => {
  const asker = await person(["viewer"]);
  const writer = await person(["viewer"]);
  const state = async (id: string) =>
    (
      await migrator.query<{ docs_state: string }>(
        "select docs_state from question where id=$1",
        [id],
      )
    ).rows[0]?.docs_state;
  const prepare = async () => {
    const question = await ask(asker, "metric", teamed);
    const answers: string[] = [];
    for (const text of ["First take.", "Second take."]) {
      const posted = questionBody.parse(
        await (
          await send(
            `/questions/${question.id}/answers`,
            "POST",
            writer.cookie,
            {
              body: text,
            },
          )
        ).json(),
      );
      answers.push(posted.answers.at(-1)?.id ?? "");
    }
    const verify = async (answer = "") => {
      expect(
        (await send(`/answers/${answer}/verify`, "POST", asker.cookie)).status,
      ).toBe(200);
    };
    const request = async () => {
      expect(
        (await send(`/questions/${question.id}/docs`, "POST", asker.cookie))
          .status,
      ).toBe(200);
    };
    return { question, answers, verify, request };
  };

  // Unverify: the gap returns to none, and a later answer starts from none.
  const one = await prepare();
  await one.verify(one.answers[0]);
  await one.request();
  expect(await state(one.question.id)).toBe("requested");
  expect(
    (
      await send(
        `/answers/${one.answers[0] ?? ""}/verify`,
        "DELETE",
        asker.cookie,
      )
    ).status,
  ).toBe(200);
  expect(await state(one.question.id)).toBe("none");
  await one.verify(one.answers[1]);
  expect(await state(one.question.id)).toBe("none");

  // An admin deletes the verified answer: the gap returns to none.
  const two = await prepare();
  await two.verify(two.answers[0]);
  await two.request();
  expect(
    (await send(`/answers/${two.answers[0] ?? ""}`, "DELETE", admin.cookie))
      .status,
  ).toBe(200);
  expect(await state(two.question.id)).toBe("none");

  // The mark moves to another answer: the gap asked for the old text, so it restarts.
  const three = await prepare();
  await three.verify(three.answers[0]);
  await three.request();
  await three.verify(three.answers[1]);
  expect(await state(three.question.id)).toBe("none");
});

it("refuses control characters in a question body and an answer body, keeping newline and tab", async () => {
  const asker = await person(["viewer"]);
  const bad = await send("/questions", "POST", asker.cookie, {
    resource_kind: "metric",
    resource_key: teamed,
    title: `Control ${tag}`,
    body: "line one\u0007 bell",
  });
  expect(bad.status).toBe(400);
  expect(
    z
      .object({ error: z.string(), field: z.string(), suggestion: z.string() })
      .parse(await bad.json()),
  ).toMatchObject({ error: "invalid_body", field: "body" });
  const question = await ask(asker, "metric", teamed, `Plain ${tag}`);
  for (const text of ["bell\u0007", "c1\u0085next", "del\u007f"]) {
    const refusal = await send(
      `/questions/${question.id}/answers`,
      "POST",
      asker.cookie,
      { body: text },
    );
    expect(refusal.status, text).toBe(400);
    expect(
      z.object({ field: z.string() }).parse(await refusal.json()).field,
    ).toBe("body");
  }
  const fine = await send(
    `/questions/${question.id}/answers`,
    "POST",
    asker.cookie,
    { body: "Line one\n\tindented line two" },
  );
  expect(fine.status).toBe(200);
});

it("sends a question to the admins when the owner tag names no team anyone holds", async () => {
  const ghost = `${open}.ghostly`;
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values($1,'metric','semantic','ghostly','Ghostly',$2,array[$2],$3::jsonb)",
    [`metric:${ghost}`, open, JSON.stringify({ tags: [`owner:ghost${tag}`] })],
  );
  try {
    const asked = await ask(await person(["viewer"]), "metric", ghost);
    expect(asked.routed_to).toEqual({ kind: "admins", label: "the admins" });
    expect(asked.routing_reason).toBe(
      "Sent to the admins, because Ghostly has no business owner who has signed in and no owner tag naming a team that exists.",
    );
  } finally {
    await migrator.query("delete from question where resource_key=$1", [ghost]);
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${ghost}`,
    ]);
  }
});

it("sends a question to the admins when the owner tag names an access role, held or not", async () => {
  const held = `access${tag}`;
  await person([held]);
  for (const role of [held, `unheld${tag}`]) {
    const owned = `${open}.${role}`;
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values($1,'metric','semantic',$4,'Role owned',$2,array[$2],$3::jsonb)",
      [
        `metric:${owned}`,
        open,
        JSON.stringify({ tags: [`owner:${role}`] }),
        role,
      ],
    );
    try {
      const asked = await ask(await person(["viewer"]), "metric", owned);
      expect(asked.routed_to).toEqual({ kind: "admins", label: "the admins" });
    } finally {
      await migrator.query("delete from question where resource_key=$1", [
        owned,
      ]);
      await migrator.query("delete from catalog_node where id=$1", [
        `metric:${owned}`,
      ]);
    }
  }
});

it("sends a question to a team whose people all joined by an invitation past its date", async () => {
  const team = `qlate${tag}`;
  const metric = `${open}.late`;
  const member = await person(["viewer", team]);
  // Accepting an invitation keeps its date, at most 7 days after it was made.
  const { rowCount } = await migrator.query(
    "update access_assignment set created_at=now()-interval '8 days', expires_at=now()-interval '1 day' where state='active' and accepted_user_id=$1 and $2=any(roles)",
    [member.principal.id, team],
  );
  expect(rowCount).toBe(1);
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values($1,'metric','semantic','late','Late',$2,array[$2],$3::jsonb)",
    [`metric:${metric}`, open, JSON.stringify({ tags: [`owner:${team}`] })],
  );
  try {
    const asked = await ask(await person(["viewer"]), "metric", metric);
    expect(asked.routed_to).toEqual({ kind: "team", label: team });
    const listed = z
      .object({ questions: z.array(z.object({ id: z.string() })) })
      .parse(
        await (
          await send("/questions?view=for_me", "GET", member.cookie)
        ).json(),
      );
    expect(listed.questions.map(({ id }) => id)).toContain(asked.id);
  } finally {
    await migrator.query("delete from question where resource_key=$1", [
      metric,
    ]);
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${metric}`,
    ]);
  }
});

it("lists a resource's verified answers only to whoever may see it", async () => {
  const path = (key: string) =>
    `/questions/answers?resource_kind=metric&resource_key=${key}`;
  const hiddenResponse = await send(path(hidden), "GET", viewer.cookie);
  const missingResponse = await send(
    path(`${open}.nothing`),
    "GET",
    viewer.cookie,
  );
  expect(hiddenResponse.status).toBe(404);
  expect(await hiddenResponse.text()).toBe(await missingResponse.text());
  const seen = await send(path(hidden), "GET", finance.cookie);
  expect(seen.status).toBe(200);
  const answers = z
    .object({
      answers: z.array(
        z.object({
          source: z.literal("people"),
          question: z.string(),
          answer: z.string(),
          answered_by: z.string().nullable(),
          verified_by: z.string().nullable(),
        }),
      ),
    })
    .parse(await seen.json()).answers;
  expect(answers.length).toBeGreaterThan(0);
  expect((await send("/questions/answers", "GET", viewer.cookie)).status).toBe(
    400,
  );
});

it("shows questions to an admin viewing as someone, and refuses every question write", async () => {
  const target = await person(["viewer"]);
  const question = await ask(target, "dataset", open);
  const started = await from(app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: {
      cookie: admin.cookie,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: target.principal.id }),
  });
  expect(started.status).toBe(200);
  const cookie = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  for (const path of [
    "/questions?view=all",
    `/questions/${question.id}`,
    "/questions/summary",
    `/questions/summary?resource_kind=dataset&resource_key=${open}`,
    `/questions/answers?resource_kind=dataset&resource_key=${open}`,
  ])
    expect((await send(path, "GET", cookie)).status, path).toBe(200);
  const writes: [string, string, object?][] = [
    ["/questions/docs", "GET"],
    [
      "/questions",
      "POST",
      { resource_kind: "dataset", resource_key: open, title: "As someone" },
    ],
    [`/questions/${question.id}/answers`, "POST", { body: "As someone." }],
    [`/questions/${question.id}`, "PATCH", { title: "As someone" }],
  ];
  for (const [path, method, body] of writes) {
    const refused = await send(path, method, cookie, body);
    expect(refused.status, `${method} ${path}`).toBe(403);
    expect(
      z.object({ code: z.string() }).parse(await refused.json()).code,
    ).toBe("access.impersonation_read_only");
  }
});

it("tells a person's name by the one naming rule, on every answer that names someone", async () => {
  const [asker, answerer] = await Promise.all([
    person(["viewer"]),
    person(["viewer"]),
  ]);
  const word = `naming${tag}`;
  const question = await ask(asker, "metric", teamed, `Who counts ${word}?`);
  const answered = questionBody.parse(
    await (
      await send(`/questions/${question.id}/answers`, "POST", answerer.cookie, {
        body: `We count ${word}.`,
      })
    ).json(),
  );
  const answerId = answered.answers[0]?.id ?? "";
  expect(
    (await send(`/answers/${answerId}/verify`, "POST", admin.cookie)).status,
  ).toBe(200);
  const rename = (who: Person, name: string) =>
    migrator.query('update "user" set name=$2 where id=$1', [
      who.principal.id,
      name,
    ]);
  const over = (via: Principal["via"]): Principal => ({
    ...asker.principal,
    via,
    client_id: via === "browser" ? null : "test-client",
    // A browser session is what may carry an address.
    ...(via === "browser" && {
      connection: { kind: "session" as const, id: "naming" },
    }),
  });
  const told = async (principal: Principal) => {
    const one = await questions.get(principal, randomUUID(), {
      id: question.id,
    });
    const verified = (await questions.verifiedOnMetric(principal, teamed)).find(
      ({ question_id }) => question_id === question.id,
    );
    return [
      one.asked_by,
      one.answers[0]?.author,
      one.answers[0]?.verified_by,
      verified?.answered_by,
      verified?.verified_by,
    ];
  };
  await rename(asker, "Sam Reyes");
  await rename(answerer, "Ada Byron");
  await rename(admin, "Kim Adeyemi");
  const plain = [
    "Sam Reyes",
    "Ada Byron",
    "Kim Adeyemi",
    "Ada Byron",
    "Kim Adeyemi",
  ];
  expect(await told(over("browser"))).toEqual(plain);
  expect(await told(over("mcp"))).toEqual(plain);
  expect(
    await questions.verifiedOnMetric(over("download_link"), teamed),
  ).toContainEqual(
    expect.objectContaining({
      question_id: question.id,
      answered_by: null,
      verified_by: null,
    }),
  );
  // A sign-in with no name of its own stores its address as the name.
  await rename(asker, asker.email);
  await rename(answerer, answerer.email);
  await rename(admin, admin.email);
  expect(await told(over("browser"))).toEqual([
    asker.email,
    answerer.email,
    admin.email,
    answerer.email,
    admin.email,
  ]);
  expect(await told(over("mcp"))).toEqual([null, null, null, null, null]);
  // A question routed to a person is named by the same rule.
  const routed = await ask(asker, "metric", owned, `Who owns ${word}?`);
  await rename(owner, owner.email);
  const shown = await questions.get(over("mcp"), randomUUID(), {
    id: routed.id,
  });
  expect(shown.routed_to).toEqual({ kind: "person", label: "one person" });
  expect(shown.routing_reason).not.toContain("@");
  expect(
    (await questions.get(over("browser"), randomUUID(), { id: routed.id }))
      .routed_to.label,
  ).toBe(owner.email);
});
