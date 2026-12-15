import { DEFAULT_UI } from "../services/ui.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BASE,
  authorizer,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { logger } from "../../test/log-sink.js";
import type { Report } from "../access/report-catalog.js";
import { createApp } from "../app.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createQuestions } from "../services/questions.js";
import { createNotifications, inboxAnswer } from "../services/alert-checks.js";
import { createNotificationDelivery } from "../services/notification-delivery.js";

/*
 * Question events reach the people they concern and no one else
 * (docs/decisions/saved_usage_questions.md, Question notifications): the
 * actor never, a person who cannot see the question's resource never, and
 * the email carries the title, the resource's label and the route, never a
 * body.
 */
const tag = randomUUID().replaceAll("-", "").slice(0, 10);
const open = `qn_open_${tag}`;
const secret = `qn_secret_${tag}`;
const owned = `${open}.net`;
const teamed = `${open}.orders`;
const TEAM = "qnteam";
const BLIND_TEAM = "qnblind";
const page = `qn${tag}/overview`;
const BODY = `SECRET_BODY_${tag}`;
const ANSWER = `SECRET_ANSWER_${tag}`;
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const directDb = new pg.Pool({ connectionString: superuserUrl() });
const BIG_TEAM = "qnbig";
const bigMetric = `${open}.big`;
const consumer = new pg.Client({ connectionString: superuserUrl() });
const audit = createAuditLog(auditPool, pool);
const catalog = {
  names: () => [open, secret],
  attributes: (name: string) =>
    Promise.resolve(
      datasetAttributes(
        name === secret ? ["domain:finance"] : ["domain:sales"],
      ),
    ),
};
const reportPath = `qn${tag}.html`;
const reports = new Map<string, Report>([
  [
    reportPath,
    {
      path: reportPath,
      label: "Team report",
      description: "",
      icon: null,
      tags: ["owner:qnrep"],
      endorsed: false,
      og_image: null,
      audience: ["qnask"],
      owner: "test",
      template: null,
      datasets: [open],
      metrics: [],
    },
  ],
]);
// The page is hidden from anyone holding the qnnopage role, decided per person.
const pageSeenBy = (principal: { roles: readonly string[] }) =>
  !principal.roles.includes("qnnopage");
const pageCalls = { link: [] as string[], view: [] as string[] };
const questions = createQuestions({
  ui: DEFAULT_UI,
  teams: [TEAM, BLIND_TEAM, BIG_TEAM, "qnrep"],
  pool,
  audit,
  authorizer,
  catalog,
  reports,
  limiter: createRateLimiter(pool),
  linkPages: (who) => {
    pageCalls.link.push(who.id);
    return Promise.resolve(
      pageSeenBy(who) ? [{ path: page, title: "Sales overview" }] : [],
    );
  },
  mayViewPage: (who, path) => {
    pageCalls.view.push(who.id);
    return Promise.resolve(path === page && pageSeenBy(who));
  },
  notificationChannels: ["inbox", "email"],
});
const notifications = createNotifications(pool, {
  ui: DEFAULT_UI,
  authorizer,
  datasets: catalog,
  audit,
  gitSha: "question-notifications",
  questionsVisibleTo: questions.visibleTo,
});
const built = build([]);
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "question-notifications",
  questions,
  notifications,
  apiKeys: apiKeyRuntime(pool),
});

type Person = { id: string; cookie: string };
async function person(roles: string[]): Promise<Person> {
  const cookie = await signIn(built, roles);
  const who = z
    .object({ id: z.string() })
    .parse(
      await (
        await from(built.rest, "/api/v1/whoami", { headers: { cookie } })
      ).json(),
    );
  return { id: who.id, cookie };
}
const send = (path: string, method = "GET", cookie?: string, body?: object) =>
  from(app, `/api/v1${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      origin: BASE,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const questionBody = z.object({
  id: z.uuid(),
  answers: z.array(z.object({ id: z.uuid() })),
});
async function ask(
  who: Person,
  kind: string,
  key: string,
  title = `Why ${tag}?`,
) {
  const response = await send("/questions", "POST", who.cookie, {
    resource_kind: kind,
    resource_key: key,
    title,
    body: BODY,
  });
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return questionBody.parse(body).id;
}
async function answer(who: Person, id: string) {
  const response = await send(`/questions/${id}/answers`, "POST", who.cookie, {
    body: ANSWER,
  });
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return questionBody.parse(body).answers.at(-1)?.id ?? "";
}
/** The question events each person holds for one question, as stored. */
async function events(questionId: string) {
  const { rows } = await migrator.query<{
    recipient_user_id: string;
    question_event: string;
  }>(
    "select recipient_user_id,question_event from notification where question_id=$1 order by created_at,id",
    [questionId],
  );
  return rows;
}
const holders = async (questionId: string, event: string) =>
  (await events(questionId))
    .filter((row) => row.question_event === event)
    .map((row) => row.recipient_user_id);
async function inbox(who: Person) {
  const response = await send("/me/notifications", "GET", who.cookie);
  expect(response.status).toBe(200);
  return inboxAnswer.parse(await response.json()).notifications;
}

let owner: Person;
let asker: Person;
let helper: Person;
let finance: Person;
let teamMember: Person;
let blind: Person;
let admin: Person;
let blindAdmin: Person;
let reportAsker: Person;
let reportMember: Person;
let reportOther: Person;
beforeAll(async () => {
  await consumer.connect();
  await consumer.query("set role sync_grant_consumer");
  [
    owner,
    asker,
    helper,
    finance,
    teamMember,
    blind,
    admin,
    blindAdmin,
    reportAsker,
    reportMember,
    reportOther,
  ] = await Promise.all([
    person(["viewer"]),
    person(["viewer"]),
    person(["viewer"]),
    person(["finance_viewer"]),
    person(["viewer", TEAM]),
    person(["viewer", BLIND_TEAM]),
    person(["admin"]),
    person(["admin", "qnnopage"]),
    person(["viewer", "qnask"]),
    person(["viewer", "qnrep", "qnask"]),
    person(["viewer", "qnrep"]),
  ]);
  const node = (
    id: string,
    kind: string,
    name: string,
    dataset: string,
    tags: string[],
    label?: string,
  ) =>
    migrator.query(
      "insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values($1,$2,'semantic',$3,$4,$5,array[$5],$6::jsonb)",
      [id, kind, name, label ?? null, dataset, JSON.stringify({ tags })],
    );
  await node(`dataset:${open}`, "dataset", open, open, [`owner:${TEAM}`]);
  // The secret dataset's owning team holds no role that may see it.
  await node(`dataset:${secret}`, "dataset", secret, secret, [
    `owner:${BLIND_TEAM}`,
  ]);
  await node(
    `metric:${owned}`,
    "metric",
    "net",
    open,
    [`owner:${TEAM}`],
    "Net sales",
  );
  await node(
    `metric:${teamed}`,
    "metric",
    "orders",
    open,
    [`owner:${TEAM}`],
    "Orders",
  );
  const { rows } = await migrator.query<{ email: string }>(
    'select email from "user" where id=$1',
    [owner.id],
  );
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,lower($2),'test')",
    [owned, rows[0]?.email ?? ""],
  );
}, 120_000);
afterAll(async () => {
  await migrator.query(
    "delete from question where resource_key like $1 or resource_key=$2",
    [`qn\\_%${tag}%`, page],
  );
  await migrator.query("delete from metric_owner where metric_key=$1", [owned]);
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [
      `dataset:${open}`,
      `dataset:${secret}`,
      `metric:${owned}`,
      `metric:${teamed}`,
    ],
  ]);
  await directDb.query("delete from access_assignment where created_by=$1", [
    `qn big ${tag}`,
  ]);
  await directDb.query('delete from "user" where id like $1', [`qnbig${tag}%`]);
  await migrator.query("delete from catalog_node where id=$1", [
    `metric:${bigMetric}`,
  ]);
  await Promise.all([auditPool.end(), consumer.end(), directDb.end()]);
});

it("notifies the assignee of a new question: the owner, the team's members or the admins, never the asker", async () => {
  const toOwner = await ask(asker, "metric", owned);
  expect(await events(toOwner)).toEqual([
    { recipient_user_id: owner.id, question_event: "asked" },
  ]);
  const toTeam = await ask(asker, "metric", teamed);
  expect(await holders(toTeam, "asked")).toEqual([teamMember.id]);
  // A team member asking reaches the rest of the team, not themself.
  const byMember = await ask(teamMember, "metric", teamed, `Mine ${tag}?`);
  expect(await holders(byMember, "asked")).toEqual([]);
  const toAdmins = await ask(asker, "page", page);
  const admins = await holders(toAdmins, "asked");
  expect(admins).toContain(admin.id);
  expect(admins).not.toContain(asker.id);
  for (const who of [owner, helper, finance, teamMember, blind])
    expect(admins).not.toContain(who.id);
  // The rows name the rule each person routes, and link to the question.
  const { rows } = await migrator.query<{
    kind: string;
    rule: string;
    link: string;
    question_label: string;
    question_routed_to: string;
  }>(
    "select kind,rule,link,question_label,question_routed_to from notification where question_id=$1",
    [toTeam],
  );
  expect(rows).toEqual([
    {
      kind: "question",
      rule: "question:asked",
      link: `/questions/${toTeam}`,
      question_label: "Orders",
      question_routed_to: `the Qnteam team`,
    },
  ]);
});

it("notifies only the people who may see a report or a page, deciding each recipient once and writing no audit row for them", async () => {
  // The team's members: one holds the report's audience role, one does not.
  const toReport = await ask(reportAsker, "report", reportPath);
  expect(await holders(toReport, "asked")).toEqual([reportMember.id]);
  expect(await holders(toReport, "asked")).not.toContain(reportOther.id);
  // Page questions go to the admins; the one who cannot see the page is left out.
  pageCalls.link.length = 0;
  pageCalls.view.length = 0;
  const toPage = await ask(helper, "page", page);
  const heard = await holders(toPage, "asked");
  expect(heard).toContain(admin.id);
  expect(heard).not.toContain(blindAdmin.id);
  expect(heard).not.toContain(helper.id);
  // The asker's own read is the only page sweep; each recipient is one decision.
  expect(pageCalls.link.every((id) => id === helper.id)).toBe(true);
  expect(pageCalls.view).toContain(admin.id);
  expect(pageCalls.view).toContain(blindAdmin.id);
  expect(new Set(pageCalls.view).size).toBe(pageCalls.view.length);
  const { rows } = await migrator.query(
    "select 1 from audit_event where principal_id=any($1::text[]) and resource_kind='page'",
    [[admin.id, blindAdmin.id]],
  );
  expect(rows).toEqual([]);
});

it("names a person with no usable name as the assignee, never by email or as the admins", async () => {
  const { rows: before } = await migrator.query<{
    name: string;
    email: string;
  }>('select name,email from "user" where id=$1', [owner.id]);
  await migrator.query('update "user" set name=$2 where id=$1', [
    owner.id,
    " ",
  ]);
  try {
    const id = await ask(helper, "metric", owned);
    const { rows } = await migrator.query<{ routed: string }>(
      "select question_routed_to as routed from notification where question_id=$1",
      [id],
    );
    expect(rows).toEqual([{ routed: "the assignee" }]);
    // The API shows the same fallback, never a blank label or sentence.
    const shown = z
      .object({
        routed_to: z.object({ kind: z.string(), label: z.string() }),
        routing_reason: z.string(),
      })
      .parse(
        await (await send(`/questions/${id}`, "GET", helper.cookie)).json(),
      );
    expect(shown.routed_to).toEqual({ kind: "person", label: "the assignee" });
    expect(shown.routing_reason).toMatch(
      /^Sent to the assignee, the business owner of /u,
    );
    expect(shown.routed_to).not.toHaveProperty("email");
    expect(rows[0]?.routed).not.toContain(
      before[0]?.email.split("@")[0] ?? "@",
    );
  } finally {
    await migrator.query('update "user" set name=$2 where id=$1', [
      owner.id,
      before[0]?.name ?? "Owner",
    ]);
  }
});

it("decides no recipient for a verify the service refuses", async () => {
  const id = await ask(helper, "page", page);
  const answerId = await answer(helper, id);
  pageCalls.view.length = 0;
  // The asker verifying their own answer is refused: self_verify.
  const self = await send(`/answers/${answerId}/verify`, "POST", helper.cookie);
  expect(self.status).toBe(403);
  expect(JSON.stringify(await self.json())).toContain("questions.self_verify");
  // Someone the question does not concern is refused as not a steward.
  const outsider = await send(
    `/answers/${answerId}/verify`,
    "POST",
    asker.cookie,
  );
  expect(outsider.status).toBe(403);
  expect(pageCalls.view).toEqual([]);
  expect(await holders(id, "verified")).toEqual([]);
});

it("notifies nobody who cannot see the question's resource", async () => {
  // Routed to a team whose members may not see the secret dataset.
  const id = await ask(finance, "dataset", secret);
  expect(await events(id)).toEqual([]);
  // An answer by an admin reaches the asker, never the blind team.
  await answer(admin, id);
  expect(await holders(id, "answered")).toEqual([finance.id]);
});

it("notifies the asker and the assignee of an answer, never its author", async () => {
  const id = await ask(asker, "metric", owned);
  await answer(helper, id);
  expect((await holders(id, "answered")).sort()).toEqual(
    [asker.id, owner.id].sort(),
  );
  // The owner answering notifies only the asker.
  await answer(owner, id);
  expect((await holders(id, "answered")).sort()).toEqual(
    [asker.id, asker.id, owner.id].sort(),
  );
});

it("notifies the asker and the answer's author of a verification, never the verifier", async () => {
  const id = await ask(asker, "metric", owned);
  const answerId = await answer(helper, id);
  const verify = await send(
    `/answers/${answerId}/verify`,
    "POST",
    owner.cookie,
  );
  expect(verify.status).toBe(200);
  expect((await holders(id, "verified")).sort()).toEqual(
    [asker.id, helper.id].sort(),
  );
  // Verifying it again changes nothing and notifies nobody again.
  expect(
    (await send(`/answers/${answerId}/verify`, "POST", owner.cookie)).status,
  ).toBe(200);
  expect(await holders(id, "verified")).toHaveLength(2);
  // The asker verifying notifies the author only.
  await send(`/answers/${answerId}/verify`, "DELETE", owner.cookie);
  expect(
    (await send(`/answers/${answerId}/verify`, "POST", asker.cookie)).status,
  ).toBe(200);
  expect((await holders(id, "verified")).sort()).toEqual(
    [asker.id, helper.id, helper.id].sort(),
  );
});

it("lists question events in the recipient's inbox only, without a body, and lets only them mark one read", async () => {
  const id = await ask(asker, "metric", owned, `Inbox ${tag}?`);
  const mine = (await inbox(owner)).find(
    (notice) => notice.kind === "question" && notice.question_id === id,
  );
  expect(mine).toMatchObject({
    kind: "question",
    event: "asked",
    title: `Inbox ${tag}?`,
    resource_label: "Net sales",
    withheld: false,
    link: `/questions/${id}`,
    read_at: null,
  });
  expect(JSON.stringify(await inbox(owner))).not.toContain(BODY);
  // Another person neither lists nor marks it.
  expect(
    (await inbox(helper)).some(
      (notice) => notice.kind === "question" && notice.question_id === id,
    ),
  ).toBe(false);
  const notice = mine?.id ?? "";
  expect(
    (await send(`/me/notifications/${notice}/read`, "POST", helper.cookie))
      .status,
  ).toBe(404);
  const { rows: unread } = await migrator.query<{ read_at: Date | null }>(
    "select read_at from notification where id=$1",
    [notice],
  );
  expect(unread[0]?.read_at).toBeNull();
  expect(
    (await send(`/me/notifications/${notice}/read`, "POST", owner.cookie))
      .status,
  ).toBe(200);
  // A question the reader can no longer see is withheld: no title, no label.
  await migrator.query(
    "update catalog_node set attrs=attrs||'{\"hidden\":true}'::jsonb where id=$1",
    [`metric:${owned}`],
  );
  try {
    expect(
      (await inbox(owner)).find(
        (item) => item.kind === "question" && item.question_id === id,
      ),
    ).toMatchObject({ withheld: true, title: null, resource_label: null });
  } finally {
    await migrator.query(
      "update catalog_node set attrs=attrs-'hidden' where id=$1",
      [`metric:${owned}`],
    );
  }
});

it("never writes a question event as the api role, for the actor, or outside its shape", async () => {
  const id = await ask(asker, "metric", teamed, `Direct ${tag}?`);
  await expect(
    pool.query(
      `insert into notification(recipient_user_id,kind,rule,question_id,question_event,question_label,question_routed_to,"group",withheld,link)
        values($1,'question','question:asked',$2::uuid,'asked','Orders','the admins','{}',false,'/questions/'||$2::text)`,
      [helper.id, id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  // The actor named as a recipient is left out by the database too.
  const { rows } = await pool.query<{ count: number }>(
    "select notification_question($1,'answered',array[$2],$2,'Orders','the admins',array['inbox'],'browser',$3) as count",
    [id, helper.id, randomUUID()],
  );
  expect(rows[0]?.count).toBe(0);
  // A question row with an alert's link, or an alert with a question, is refused.
  await expect(
    migrator.query(
      `insert into notification(recipient_user_id,kind,rule,question_id,question_event,question_label,question_routed_to,"group",withheld,link)
        values($1,'question','question:asked',$2,'asked','Orders','the admins','{}',false,'/catalog/metrics/a/b')`,
      [helper.id, id],
    ),
  ).rejects.toMatchObject({ constraint: "notification_link" });
  await expect(
    migrator.query(
      `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link,question_id)
        values($1,'r','info','a.b',current_date,'{}',false,'/catalog/metrics/a/b',$2)`,
      [helper.id, id],
    ),
  ).rejects.toMatchObject({ constraint: "notification_kind" });
  await expect(
    migrator.query(
      `insert into notification(recipient_user_id,rule,"group",withheld,link)
        values($1,'r','{}',false,'/catalog/metrics/a/b')`,
      [helper.id],
    ),
  ).rejects.toMatchObject({ constraint: "notification_kind" });
});

it("emails a question event with its title, label and route only, and withholds it from a recipient who lost sight of it", async () => {
  const delivery = createNotificationDelivery({
    pool,
    gitSha: "question-notifications",
    authorizer,
    datasets: catalog,
    audit,
    questionsVisibleTo: questions.visibleTo,
    onFailure: () => {
      throw new Error("unexpected timer");
    },
  });
  async function deliver(id: string) {
    // Move this question's email ahead of anything else queued.
    await migrator.query(
      `update notification_delivery d set due_at=clock_timestamp()-interval '400 days'
        from notification n where n.id=d.notification_id and n.question_id=$1 and d.channel='email'`,
      [id],
    );
    const claim = (
      await consumer.query<{ claim: { batch_id: string } | null }>(
        "select public.notification_delivery_take() as claim",
      )
    ).rows[0]?.claim;
    if (!claim) throw new Error("Missing claim");
    await delivery.review();
    const released = (
      await consumer.query<{
        release: { items: Record<string, unknown>[] } | null;
      }>("select public.notification_delivery_release($1) as release", [
        claim.batch_id,
      ])
    ).rows[0]?.release;
    await consumer.query(
      "select public.notification_delivery_finish($1,'ok')",
      [claim.batch_id],
    );
    return released?.items ?? [];
  }
  await migrator.query(
    "insert into notification_setting(user_id,channels) values($1,array['inbox','email']) on conflict (user_id) do update set channels=excluded.channels",
    [owner.id],
  );
  const shown = await ask(asker, "metric", owned, `Email ${tag}?`);
  const items = await deliver(shown);
  expect(items).toEqual([
    {
      kind: "question",
      event: "asked",
      title: `Email ${tag}?`,
      resource: "Net sales",
      routed_to: expect.any(String) as string,
      withheld: false,
      link: `/questions/${shown}`,
    },
  ]);
  expect(JSON.stringify(items)).not.toContain(BODY);
  const { rows: decided } = await migrator.query<{ decision: string }>(
    "select decision from audit_event where action='notification_delivery_question' and resource_id=$1",
    [shown],
  );
  expect(decided).toEqual([{ decision: "allow" }]);
  // Hidden before delivery: the email carries only the link.
  const lost = await ask(asker, "metric", owned, `Lost ${tag}?`);
  await migrator.query(
    "update catalog_node set attrs=attrs||'{\"hidden\":true}'::jsonb where id=$1",
    [`metric:${owned}`],
  );
  try {
    expect(await deliver(lost)).toEqual([
      { withheld: true, link: `/questions/${lost}` },
    ]);
  } finally {
    await migrator.query(
      "update catalog_node set attrs=attrs-'hidden' where id=$1",
      [`metric:${owned}`],
    );
  }
});

const rateWindow = (who: Person, bucket: string, count: number) =>
  migrator.query(
    `insert into query_rate(principal_kind,principal_id,window_start,count,bucket)
     values('person',$1,to_timestamp(floor(extract(epoch from now())/3600)*3600),$2,$3)
     on conflict (bucket,principal_kind,principal_id,window_start) do update set count=$2`,
    [who.id, count, bucket],
  );

it("limits answers to 30 an hour and verifications to 20 an hour per person, refusing with a suggestion", async () => {
  const fresh = await person(["viewer"]);
  const id = await ask(fresh, "metric", owned);
  const answerId = await answer(helper, id);
  await rateWindow(helper, "question_answer", 30);
  const refusedAnswer = await send(
    `/questions/${id}/answers`,
    "POST",
    helper.cookie,
    { body: ANSWER },
  );
  expect(refusedAnswer.status).toBe(429);
  expect(await refusedAnswer.json()).toMatchObject({
    error: "questions.rate_limited",
    field: "questions",
    value: 30,
    suggestion: expect.any(String) as string,
  });
  const { rows } = await migrator.query<{ count: number }>(
    "select count(*)::int as count from answer where question_id=$1",
    [id],
  );
  expect(rows[0]?.count).toBe(1);
  // Asking is a separate bucket and still open for the same person.
  expect(await ask(helper, "metric", owned, `Own ${tag}?`)).toEqual(
    expect.any(String),
  );
  await rateWindow(owner, "question_verify", 20);
  for (const method of ["POST", "DELETE"]) {
    const response = await send(
      `/answers/${answerId}/verify`,
      method,
      owner.cookie,
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      error: "questions.rate_limited",
      value: 20,
    });
  }
  expect(await holders(id, "verified")).toEqual([]);
});

it("names at most 500 recipients: 501 raises 22023 and writes nothing", async () => {
  const fresh = await person(["viewer"]);
  const id = await ask(fresh, "metric", owned);
  const before = (await events(id)).length;
  const crowd = Array.from(
    { length: 501 },
    (_, index) => `nobody${String(index)}`,
  );
  await expect(
    pool.query("select notification_question($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
      id,
      "answered",
      crowd,
      fresh.id,
      "Net sales",
      "the admins",
      ["inbox"],
      "api",
      randomUUID(),
    ]),
  ).rejects.toMatchObject({ code: "22023" });
  expect((await events(id)).length).toBe(before);
});

it("answers a question routed to a 500-member team and an outside asker, telling 500 people", async () => {
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values($1,'metric','semantic','big','Big',$2,array[$2],$3::jsonb)",
    [
      `metric:${bigMetric}`,
      open,
      JSON.stringify({ tags: [`owner:${BIG_TEAM}`] }),
    ],
  );
  await directDb.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
     select 'qnbig'||$1||g,'Big '||g,'big'||g||'@qnbig'||$1||'.example.com','dev',true,now()
     from generate_series(1,500) g`,
    [tag],
  );
  await directDb.query(
    `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
     select u.email,'dev',array['viewer',$2],$3,u.id,now() from "user" u where u.id like $1`,
    [`qnbig${tag}%`, BIG_TEAM, `qn big ${tag}`],
  );
  const outsider = await person(["viewer"]);
  const id = await ask(outsider, "metric", bigMetric);
  expect(await holders(id, "asked")).toHaveLength(500);
  const response = await send(
    `/questions/${id}/answers`,
    "POST",
    admin.cookie,
    {
      body: ANSWER,
    },
  );
  expect(response.status, JSON.stringify(await response.json())).toBe(200);
  // The asker first, then the team in order, cut at 500 in all.
  const told = await holders(id, "answered");
  expect(told).toHaveLength(500);
  expect(told).toContain(outsider.id);
}, 180_000);
