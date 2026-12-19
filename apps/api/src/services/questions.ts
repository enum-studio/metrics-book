import { sentence } from "@metrics-book/charts";
import type pg from "pg";
import type { Authorizer } from "../access/authorize.js";
import { nameFor, type Principal } from "../access/principal.js";
import type { ReportCatalog } from "../access/report-catalog.js";
import type { AuditLog } from "../audit/audit-log.js";
import { QUESTIONS_WRITE_SCOPE } from "../auth/requested-scope.js";
import { catalogTag } from "./catalog-tree.js";
import type { NotFoundCode } from "./codes.js";
import {
  type DatasetCatalog,
  notFound,
  ServiceError,
  unavailable,
} from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { visibleReportIds, type ReportLookup } from "./reports.js";
import { linked } from "./links.js";
import type { Ui } from "./ui.js";
import { visibleDatasets } from "./visibility.js";
import { grantShape } from "../access/database-access.js";
import {
  answerShape,
  docsGapShape,
  questionShape,
  questionSummaryRow,
  RESOURCE_ANSWER_LIMIT,
  resourceAnswersShape,
  type QuestionEdit,
  type QuestionInput,
  type QuestionListQuery,
} from "./question-shapes.js";
import {
  verifiedAnswersOn,
  visibleQuestion,
  type Seen,
} from "./question-visibility.js";
import { questionRefusal } from "./question-refusals.js";

/**
 * Questions on one resource, routed to its owner, and their answers
 * (docs/specs/2026-11-30-saved-usage-questions-adoption.md, S3, and
 * docs/decisions/saved_usage_questions.md). A question exists only for
 * whoever may see its resource. The question and answer constraints decide
 * what is valid; this service maps their names to refusals.
 */
type Kind = QuestionInput["resource_kind"];
type Action =
  | "describe"
  | "create"
  | "edit"
  | "delete"
  | "answer"
  | "verify"
  | "unverify"
  | "docs_request"
  | "docs_close";
type QuestionRow = {
  id: string;
  resource_kind: Kind;
  resource_key: string;
  title: string;
  body: string | null;
  asked_by: string | null;
  asked_by_name: string | null;
  asked_via: "web" | "mcp" | "cli" | "api";
  asked_client: string | null;
  assignee_kind: "person" | "team" | "admins";
  assignee: string | null;
  assignee_name: string | null;
  status: "open" | "answered" | "verified";
  docs_state: "none" | "requested" | "closed";
  docs_closed_by: string | null;
  answer_count: number;
  node_label: string | null;
  node_name: string | null;
  node_dataset: string | null;
  created_at: Date;
  updated_at: Date;
  cursor: string;
};
type AnswerRow = {
  id: string;
  question_id: string;
  body: string;
  author: string | null;
  author_name: string | null;
  created_at: Date;
  edited_at: Date | null;
  verified_at: Date | null;
  verified_by: string | null;
  verified_by_name: string | null;
};
type Pages = (
  principal: Principal,
) => Promise<readonly { path: string; title: string }[]>;

const ROW = `q.id,q.resource_kind,q.resource_key,q.title,q.body,q.asked_by,q.asked_via,q.asked_client,
  q.assignee_kind,q.assignee,q.status,q.docs_state,q.docs_closed_by,q.created_at,q.updated_at,
  to_char(q.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '_' || q.id as cursor,
  (select u.name from "user" u where u.id=q.asked_by) as asked_by_name,
  (select u.name from "user" u where q.assignee_kind='person' and u.id=q.assignee) as assignee_name,
  (select count(*)::int from answer a where a.question_id=q.id) as answer_count,
  (select coalesce(n.label,n.name) from catalog_node n where n.id=q.resource_kind || ':' || q.resource_key) as node_label,
  (select n.name from catalog_node n where q.resource_kind='metric' and n.id='metric:' || q.resource_key) as node_name,
  (select n.dataset from catalog_node n where q.resource_kind='metric' and n.id='metric:' || q.resource_key) as node_dataset`;
const ANSWER = `a.id,a.question_id,a.body,a.author,a.created_at,a.edited_at,a.verified_at,a.verified_by,
  (select u.name from "user" u where u.id=a.author) as author_name,
  (select u.name from "user" u where u.id=a.verified_by) as verified_by_name`;
/** The most people one event names: the database refuses more. */
const MAX_RECIPIENTS = 500;
const RESOURCE_NOT_FOUND: Record<Kind, NotFoundCode> = {
  metric: "metric_not_found",
  dataset: "dataset_not_found",
  page: "page_not_found",
  report: "report_not_found",
};
const iso = (value: Date | null) =>
  value === null ? null : value.toISOString();
const missing = () => notFound("question_not_found");

/** A client's name as it registered, made storable: no control characters, at most 80 characters. */
export function clientLabel(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const clean = name
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return clean === "" ? null : clean;
}

export function createQuestions(deps: {
  pool: pg.Pool;
  audit: AuditLog;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  reports: ReportCatalog;
  limiter: RateLimiter;
  linkPages?: Pages;
  /** One unaudited decision of `view` on one exact page, for a recipient. */
  mayViewPage: (principal: Principal, path: string) => Promise<boolean>;
  /** The channels this project delivers on; the inbox always. */
  notificationChannels?: readonly string[];
  /** What the project serves; links follow it. */
  ui: Ui;
  /** The teams the project declares (declaredTeams): an owner tag may name one. */
  teams: readonly string[];
}) {
  const { pool, audit, authorizer } = deps;
  const { ui } = deps;
  const hrefOf = (answer: ReturnType<typeof linked>) => ({
    href: answer.link,
    link_target: answer.link_target,
  });
  const lookup: ReportLookup = {
    names: () => [...deps.reports.keys()],
    attributes: (path) => {
      const report = deps.reports.get(path);
      return Promise.resolve(
        report
          ? {
              audience: [...report.audience],
              owner: report.owner,
              datasets: [...report.datasets],
            }
          : null,
      );
    },
  };

  async function record(
    principal: Principal,
    requestId: string,
    action: Action,
    kind: "question" | "answer",
    id: string,
    error?: ServiceError,
    rows?: number,
  ) {
    try {
      await audit.record({
        principal,
        requestId,
        action,
        resource: { kind, id },
        decision: error ? "deny" : "allow",
        status: error?.code ?? "ok",
        ...(error && { reason: error.code }),
        ...(rows !== undefined && { rows }),
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  }

  /** Who may read: anyone signed in, a person or a service account, but no visitor or export renderer. */
  function requireReader(principal: Principal) {
    if (
      principal.kind === "anonymous" ||
      principal.page_export ||
      principal.alert_test
    )
      throw new ServiceError(
        403,
        "questions.person_required",
        "Questions are for signed-in people and service accounts.",
        undefined,
        {
          field: "principal",
          rule: "a signed-in person or service account",
          suggestion: "Sign in to read questions.",
        },
      );
  }
  /** Who may write: a person's own sign-in in the browser or mb-cli, or, to ask only, their agent through MCP. */
  function writer(principal: Principal, mcp = false) {
    return (
      principal.kind === "person" &&
      !principal.impersonation &&
      !principal.page_export &&
      !principal.alert_test &&
      (principal.via === "browser" ||
        (["api", "cli"].includes(principal.via) &&
          principal.client_id === "mb-cli") ||
        (mcp && principal.via === "mcp"))
    );
  }
  function requireWriter(principal: Principal, mcp = false) {
    if (principal.impersonation)
      throw new ServiceError(
        403,
        "access.impersonation_read_only",
        "Impersonation is read only. Stop impersonating to ask or answer.",
        undefined,
        {
          field: "principal",
          rule: "no writes while impersonating",
          suggestion: "Stop impersonating and act as yourself.",
        },
      );
    if (!writer(principal, mcp))
      throw new ServiceError(
        403,
        "questions.person_required",
        "Questions are asked and answered by a person. Sign in as yourself in the browser or the Metrics Book CLI.",
        undefined,
        {
          field: "principal",
          rule: mcp
            ? "a person's own sign-in through MCP, the browser or mb-cli"
            : "a person's own browser or mb-cli sign-in",
          suggestion:
            "Sign in with your own account; a service account cannot ask or answer.",
        },
      );
    // Asking through an agent is a write the person consents to on its own,
    // as alerts:write is for personal alerts.
    if (
      principal.via === "mcp" &&
      !principal.scopes?.includes(QUESTIONS_WRITE_SCOPE)
    )
      throw new ServiceError(
        403,
        "questions.scope_required",
        "Asking a question through an agent needs the questions:write scope.",
        undefined,
        {
          field: "scope",
          value: principal.scopes?.join(" ") ?? "",
          rule: "ask_question requires questions:write",
          suggestion:
            "Reconnect the Metrics Book connector and allow questions:write on the consent screen, or ask in the browser.",
        },
      );
  }

  async function decide<T>(
    principal: Principal,
    requestId: string,
    action: Action,
    kind: "question" | "answer",
    id: string,
    work: (
      allow: (resourceId?: string, rows?: number) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    try {
      return await work((resourceId = id, rows) =>
        record(principal, requestId, action, kind, resourceId, undefined, rows),
      );
    } catch (cause) {
      if (cause instanceof ServiceError && cause.code === "unavailable")
        throw cause;
      const error = cause instanceof ServiceError ? cause : unavailable(cause);
      // The impersonation guard has already written a fail-closed deny row for
      // every impersonated /api/v1/questions call before the route.
      if (!principal.impersonation)
        await record(principal, requestId, action, kind, id, error);
      throw error;
    }
  }

  /** Runs a change with its allow audit row recorded before commit: the change never lands unaudited. */
  async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>) {
    const client = await pool.connect().catch((cause: unknown) => {
      throw unavailable(cause);
    });
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      client.release();
      return result;
    } catch (cause) {
      try {
        await client.query("rollback");
        client.release();
      } catch (rollbackError) {
        client.release(true);
        throw unavailable(rollbackError);
      }
      throw questionRefusal(cause);
    }
  }
  const query = <R extends pg.QueryResultRow>(
    db: Pick<pg.Pool, "query">,
    text: string,
    values: unknown[],
  ) =>
    db.query<R>(text, values).catch((cause: unknown) => {
      throw questionRefusal(cause);
    });

  /**
   * What the caller may see, decided once per request. Pages are decided
   * always, never, or only when some page question exists.
   */
  async function seen(
    principal: Principal,
    pagesToo: "always" | "never" | "if_any" = "if_any",
  ): Promise<Seen & { titles: Map<string, string> }> {
    try {
      const [datasets, reports, anyPage] = await Promise.all([
        visibleDatasets(authorizer, deps.catalog, principal),
        visibleReportIds(authorizer, lookup, principal),
        pagesToo === "always"
          ? Promise.resolve(true)
          : pagesToo === "if_any" && deps.linkPages
            ? pool
                .query<{ found: boolean }>(
                  "select exists(select from question where resource_kind='page') as found",
                )
                .then(({ rows }) => rows[0]?.found === true)
            : Promise.resolve(false),
      ]);
      const pages =
        anyPage && deps.linkPages ? await deps.linkPages(principal) : [];
      return {
        datasets,
        reports: reports.map((id) => id.slice("report:".length)),
        pages: pages.map((page) => page.path),
        titles: new Map(pages.map((page) => [page.path, page.title])),
      };
    } catch (cause) {
      throw unavailable(cause);
    }
  }

  function resourceOf(row: QuestionRow, titles: Map<string, string>) {
    const { resource_kind: kind, resource_key: key } = row;
    if (kind === "metric") {
      const dataset = row.node_dataset ?? key.slice(0, key.indexOf("."));
      const name = row.node_name ?? key.slice(key.indexOf(".") + 1);
      return {
        kind,
        key,
        label: row.node_label ?? key,
        ...hrefOf(linked(ui, "metric", { dataset, name })),
      };
    }
    if (kind === "dataset")
      return {
        kind,
        key,
        label: row.node_label ?? key,
        ...hrefOf(linked(ui, "dataset", { name: key })),
      };
    if (kind === "report")
      return {
        kind,
        key,
        label: deps.reports.get(key)?.label ?? key,
        ...hrefOf(linked(ui, "report", { path: key })),
      };
    return {
      kind,
      key,
      label: titles.get(key) ?? key,
      ...hrefOf(linked(ui, "page", { path: key })),
    };
  }
  function routedTo(principal: Principal, row: QuestionRow) {
    if (row.assignee_kind === "person")
      return {
        kind: "person" as const,
        label: stored(
          row.assignee_name === null
            ? "a former member"
            : (nameFor(principal, row.assignee_name) ?? "one person"),
          "the assignee",
        ),
      };
    if (row.assignee_kind === "team")
      return { kind: "team" as const, label: row.assignee ?? "a team" };
    return { kind: "admins" as const, label: "the admins" };
  }
  function routingReason(
    principal: Principal,
    row: QuestionRow,
    label: string,
  ) {
    const to = routedTo(principal, row);
    if (to.kind === "person")
      return `Sent to ${to.label}, the business owner of ${label}.`;
    if (to.kind === "team")
      return `Sent to the ${sentence(to.label)} team, which owns ${label}.`;
    return `Sent to the admins, because ${label} has no business owner who has signed in and no owner tag naming a team that exists.`;
  }
  function roles(
    principal: Principal,
    row: Pick<QuestionRow, "assignee_kind" | "assignee" | "asked_by">,
  ) {
    const admin = principal.roles.includes("admin");
    const person = principal.kind === "person";
    const assignee =
      row.assignee_kind === "person"
        ? person && row.assignee === principal.id
        : row.assignee_kind === "team"
          ? row.assignee !== null && principal.roles.includes(row.assignee)
          : admin;
    return { admin, assignee, asker: person && row.asked_by === principal.id };
  }
  function summary(
    principal: Principal,
    row: QuestionRow,
    titles: Map<string, string>,
  ) {
    return questionSummaryRow.parse({
      id: row.id,
      resource: resourceOf(row, titles),
      title: row.title,
      status: row.status,
      asked_by: nameFor(principal, row.asked_by_name),
      asked_via: row.asked_via,
      asked_client: row.asked_client,
      routed_to: routedTo(principal, row),
      answer_count: row.answer_count,
      docs_state: row.docs_state,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    });
  }

  /** The question if the caller may see its resource, else the same refusal as a missing one. */
  async function load(
    db: Pick<pg.Pool, "query">,
    view: Seen,
    id: string,
    lock = false,
  ): Promise<QuestionRow> {
    const { rows } = await query<QuestionRow>(
      db,
      `select ${ROW} from question q where q.id=$1 and ${visibleQuestion(2, 3, 4)}${lock ? " for update of q" : ""}`,
      [id, view.datasets, view.reports, view.pages],
    );
    const row = rows[0];
    if (row === undefined) throw missing();
    return row;
  }
  async function loadAnswer(
    db: Pick<pg.Pool, "query">,
    view: Seen,
    id: string,
    lock = false,
  ): Promise<{ answer: AnswerRow; question: QuestionRow }> {
    const { rows } = await query<AnswerRow>(
      db,
      `select ${ANSWER} from answer a where a.id=$1`,
      [id],
    );
    const answer = rows[0];
    if (answer === undefined) throw missing();
    const question = await load(db, view, answer.question_id, lock);
    if (lock)
      await query(db, "select 1 from answer where id=$1 for update", [id]);
    return { answer, question };
  }

  /** The resource a new question sits on, if the caller may see it: its owner tag and label. */
  async function resource(
    view: Seen & { titles: Map<string, string> },
    kind: Kind,
    key: string,
  ): Promise<{ owner: string | null; dataset: string | null }> {
    const hidden = () => notFound(RESOURCE_NOT_FOUND[kind]);
    if (kind === "report") {
      const report = deps.reports.get(key);
      if (!report || !view.reports.includes(key)) throw hidden();
      const owners = report.tags
        .filter((tag) => tag.startsWith("owner:"))
        .map((tag) => tag.slice("owner:".length));
      return {
        owner: owners.length === 1 ? (owners[0] ?? null) : null,
        dataset: null,
      };
    }
    // Pages carry no owner tag: their questions go to the admins.
    if (kind === "page") {
      if (!view.pages.includes(key)) throw hidden();
      return { owner: null, dataset: null };
    }
    const { rows } = await query<{ attrs: unknown; dataset: string | null }>(
      pool,
      `select attrs,dataset from catalog_node where id=$1 and kind=$2 and not (attrs @> '{"hidden":true}'::jsonb)`,
      [`${kind}:${key}`, kind],
    );
    const node = rows[0];
    const dataset = kind === "dataset" ? key : node?.dataset;
    if (!node || !dataset || !view.datasets.includes(dataset)) throw hidden();
    return {
      owner: catalogTag(node.attrs, "owner"),
      dataset: kind === "metric" ? dataset : null,
    };
  }
  /** Business owner of a metric, else the owning team, else the admins. */
  async function route(
    client: Pick<pg.Pool, "query">,
    kind: Kind,
    key: string,
    owner: string | null,
  ): Promise<{ kind: "person" | "team" | "admins"; assignee: string | null }> {
    if (kind === "metric") {
      const { rows } = await client.query<{ id: string }>(
        `select u.id from metric_owner o join "user" u on public.access_fold(u.email)=o.email
          where o.metric_key=$1 and not coalesce(u.banned,false) order by u.id limit 1`,
        [key],
      );
      const person = rows[0];
      if (person) return { kind: "person", assignee: person.id };
    }
    // A team the project declares, with a home or a person who holds its role.
    // A tag naming another would reach nobody, and an access role is no team.
    // The expires_at of an assignment is its invitation's: once accepted, the
    // person keeps the role after that date (access_person).
    // The question stores at most 63 characters.
    if (owner !== null && owner.length <= 63 && deps.teams.includes(owner)) {
      const { rows: known } = await client.query<{ found: boolean }>(
        `select exists(select from team_home where role=$1)
          or exists(select from access_assignment where state='active' and $1=any(roles)) as found`,
        [owner],
      );
      if (known[0]?.found === true) return { kind: "team", assignee: owner };
    }
    return { kind: "admins", assignee: null };
  }

  async function detail(
    principal: Principal,
    db: Pick<pg.Pool, "query">,
    row: QuestionRow,
    titles: Map<string, string>,
  ) {
    const { rows } = await query<AnswerRow>(
      db,
      `select ${ANSWER} from answer a where a.question_id=$1 order by (a.verified_at is null),a.created_at,a.id limit 500`,
      [row.id],
    );
    const can = writer(principal);
    const who = roles(principal, row);
    const steward = can && (who.assignee || who.asker || who.admin);
    const base = summary(principal, row, titles);
    return questionShape.parse({
      ...base,
      body: row.body,
      routing_reason: routingReason(principal, row, base.resource.label),
      docs_closed_by: row.docs_closed_by,
      answers: rows.map((answer) =>
        answerShape.parse({
          id: answer.id,
          body: answer.body,
          author: nameFor(principal, answer.author_name),
          created_at: answer.created_at.toISOString(),
          edited_at: iso(answer.edited_at),
          verified: answer.verified_at !== null,
          verified_at: iso(answer.verified_at),
          verified_by: nameFor(principal, answer.verified_by_name),
          can_edit: can && answer.author === principal.id,
          can_verify:
            steward &&
            (answer.author !== principal.id || who.assignee || who.admin),
          can_delete: can && who.admin,
        }),
      ),
      permissions: {
        can_answer: can,
        can_verify: steward,
        can_edit: can && who.asker,
        can_delete: can && who.admin,
        can_request_docs:
          steward && row.status === "verified" && row.docs_state === "none",
        can_close_docs: steward && row.docs_state === "requested",
      },
    });
  }

  /** A requested docs gap needs a verified answer; once none is left it returns to none. */
  async function reopenDocs(db: pg.PoolClient, questionId: string) {
    await db.query(
      `update question q set docs_state='none',updated_at=now()
        where q.id=$1 and q.docs_state='requested'
          and not exists(select from answer a where a.question_id=q.id and a.verified_at is not null)`,
      [questionId],
    );
  }

  function refuseVerify(
    principal: Principal,
    question: QuestionRow,
    answer: { author: string | null },
    id: string,
    verified: boolean,
  ) {
    refuseUnlessSteward(
      principal,
      question,
      verified ? "verify an answer" : "unverify an answer",
    );
    const who = roles(principal, question);
    // An asker who answers their own question has not had it answered:
    // only the owner the question went to or an admin may verify it.
    if (
      verified &&
      answer.author === principal.id &&
      !who.assignee &&
      !who.admin
    )
      throw new ServiceError(
        403,
        "questions.self_verify",
        "You cannot verify your own answer to a question you asked.",
        undefined,
        {
          field: "id",
          value: id,
          rule: "an answer's author verifies it only as the assignee or an admin",
          suggestion:
            "The assignee, the asker or an admin may verify, not your own answer unless you are the assignee or an admin. Ask the person or team in routed_to, or an admin, to verify it.",
        },
      );
  }
  function refuseUnlessSteward(
    principal: Principal,
    row: QuestionRow,
    what: string,
  ) {
    const who = roles(principal, row);
    if (!(who.assignee || who.asker || who.admin))
      throw new ServiceError(
        403,
        "questions.forbidden",
        `Only the person or team the question went to, its asker or an admin can ${what}.`,
        undefined,
        {
          field: "id",
          rule: "assignee, asker or admin",
          suggestion: "Ask the assignee named in routed_to, or an admin.",
        },
      );
  }
  const onlyAuthor = (field: "question" | "answer") =>
    new ServiceError(
      403,
      "questions.forbidden",
      `Only the author can edit this ${field}.`,
      undefined,
      {
        field: "id",
        rule: "authors edit their own text",
        suggestion: `Post a new ${field === "question" ? "question" : "answer"} instead.`,
      },
    );
  const onlyAdmin = () =>
    new ServiceError(
      403,
      "questions.forbidden",
      "Only an admin can delete questions and answers.",
      undefined,
      {
        field: "id",
        rule: "admins delete",
        suggestion: "Ask an admin to delete it, or edit your own text.",
      },
    );

  /** The people a question's route reaches: its person, the holders of its team role, or the admins. */
  async function assignees(
    db: Pick<pg.Pool, "query">,
    row: Pick<QuestionRow, "assignee_kind" | "assignee">,
  ): Promise<string[]> {
    if (row.assignee_kind === "person")
      return row.assignee === null ? [] : [row.assignee];
    const role = row.assignee_kind === "team" ? row.assignee : "admin";
    if (role === null) return [];
    const { rows } = await db.query<{ id: string }>(
      // offset 0 keeps the subquery whole, so each person's grant is read
      // once rather than once for each condition that names it.
      `select s.id from (select u.id,access_person(u.id) as grant from "user" u where not coalesce(u.banned,false) offset 0) s
        where jsonb_typeof(s.grant->'roles')='array' and s.grant->'roles' ? $1 order by s.id limit 500`,
      [role],
    );
    return rows.map(({ id }) => id);
  }
  /** A label stored with a notification: no control characters, at most 200 characters. */
  const stored = (text: string, fallback = "a resource") =>
    text
      .replaceAll(/[\p{Cc}\p{Cf}]/gu, " ")
      .replaceAll(/\s+/gu, " ")
      .trim()
      .slice(0, 200)
      .trim() || fallback;
  /**
   * Whether a person may see the question's own resource, decided by one
   * Cerbos check of that dataset, report or page with their roles, as the
   * visibility predicate of this service reads it. The question's row (the
   * catalog node exists, a metric is not hidden) is already settled by the
   * actor's own read of it.
   */
  async function mayReadResource(
    row: Pick<QuestionRow, "resource_kind" | "resource_key" | "node_dataset">,
    person: Principal,
  ) {
    const { resource_kind: kind, resource_key: key } = row;
    if (kind === "page") return await deps.mayViewPage(person, key);
    if (kind === "report") {
      const attr = await lookup.attributes(key);
      if (attr === null) return false;
      const [allowed] = await authorizer.authorize(person, "view", [
        { kind: "report", id: `report:${key}`, attr },
      ]);
      return allowed === true;
    }
    const dataset =
      kind === "dataset"
        ? key
        : (row.node_dataset ?? key.slice(0, key.indexOf(".")));
    const attr = await deps.catalog.attributes(dataset);
    if (attr === null) return false;
    const [allowed] = await authorizer.authorize(person, "describe", [
      { kind: "dataset", id: dataset, attr },
    ]);
    return allowed === true;
  }
  /**
   * The people an event concerns who may see the question's resource now,
   * at most 500: the actor and a person who cannot see the resource are never
   * among them. It reads and decides only; the write's transaction passes the
   * result to `notify`. The decisions carry the audit vocabulary's generic
   * `api` channel: they are the service's own checks, not an alert check.
   */
  async function audience(
    db: Pick<pg.Pool, "query">,
    principal: Principal,
    requestId: string,
    row: Pick<QuestionRow, "resource_kind" | "resource_key" | "node_dataset">,
    candidates: (string | null)[],
  ): Promise<string[]> {
    if (principal.kind !== "person" || principal.impersonation) return [];
    const ids = [
      ...new Set(
        candidates.filter(
          (id): id is string => id !== null && id !== principal.id,
        ),
      ),
    ].slice(0, MAX_RECIPIENTS);
    if (ids.length === 0) return [];
    try {
      const { rows: grants } = await db.query<{ id: string; grant: unknown }>(
        `select u.id,access_person(u.id) as grant from "user" u where u.id=any($1::text[]) and not coalesce(u.banned,false) order by u.id`,
        [ids],
      );
      const recipients: string[] = [];
      // Cerbos queues a few decisions at a time.
      for (let start = 0; start < grants.length; start += 8) {
        const decided = await Promise.all(
          grants.slice(start, start + 8).map(async ({ id, grant }) => {
            const parsed = grantShape.safeParse(grant);
            if (!parsed.success || parsed.data.roles.length === 0) return null;
            const allowed = await mayReadResource(row, {
              kind: "person",
              id,
              roles: parsed.data.roles,
              attributes: parsed.data.attributes,
              via: "api",
              client_id: requestId,
            });
            return allowed ? id : null;
          }),
        );
        for (const id of decided) if (id !== null) recipients.push(id);
      }
      return recipients;
    } catch (cause) {
      throw unavailable(cause);
    }
  }
  /**
   * Notifies the recipients `audience` decided, in the write's own
   * transaction, so a rolled-back write notifies nobody. The notification
   * holds the resource's label and the route, never a body.
   */
  async function notify(
    db: pg.PoolClient,
    principal: Principal,
    requestId: string,
    row: QuestionRow,
    event: "asked" | "answered" | "verified",
    recipients: string[],
    titles: Map<string, string>,
  ) {
    if (recipients.length === 0) return;
    const to = routedTo(principal, row);
    await db.query("select notification_question($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
      row.id,
      event,
      recipients,
      principal.id,
      stored(resourceOf(row, titles).label),
      to.kind === "team"
        ? stored(`the ${sentence(to.label)} team`, "a team")
        : to.kind === "person"
          ? // Stored, and read later over any channel: never an address.
            stored(
              to.label.includes("@") ? "one person" : to.label,
              "the assignee",
            )
          : "the admins",
      deps.notificationChannels ?? ["inbox"],
      principal.via,
      requestId,
    ]);
  }

  /**
   * Counts one more of a person's hourly bucket and refuses the one past the
   * limit with its retry time, as every hourly question limit does.
   */
  async function limited(
    principal: Principal,
    bucket: "question" | "question_answer" | "question_verify",
    refusal: { limit: number; what: string; rule: string; suggestion: string },
  ) {
    const taken = await deps.limiter
      .take(principal, bucket)
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    if (!taken.allowed)
      throw new ServiceError(
        429,
        "questions.rate_limited",
        `You have ${refusal.what} in the last hour. Retry after ${String(taken.retryAfter)} s.`,
        taken.retryAfter,
        {
          field: "questions",
          value: refusal.limit,
          rule: refusal.rule,
          suggestion: refusal.suggestion,
        },
      );
  }

  async function create(
    principal: Principal,
    requestId: string,
    input: QuestionInput,
    client?: string | null,
  ) {
    const mcp = principal.via === "mcp";
    return decide(
      principal,
      requestId,
      "create",
      "question",
      "new",
      async (allow) => {
        requireWriter(principal, mcp);
        const view = await seen(
          principal,
          input.resource_kind === "page" ? "always" : "never",
        );
        const { owner, dataset } = await resource(
          view,
          input.resource_kind,
          input.resource_key,
        );
        await limited(principal, "question", {
          limit: 10,
          what: "asked 10 questions",
          rule: "at most 10 questions an hour and 50 a day per person",
          suggestion:
            "Search the definitions first, then ask the remaining question later.",
        });
        const to = await route(
          pool,
          input.resource_kind,
          input.resource_key,
          owner,
        );
        // Cerbos decides who hears of it before the transaction opens.
        const recipients = await audience(
          pool,
          principal,
          requestId,
          {
            resource_kind: input.resource_kind,
            resource_key: input.resource_key,
            node_dataset: dataset,
          },
          await assignees(pool, {
            assignee_kind: to.kind,
            assignee: to.assignee,
          }),
        );
        return transaction(async (db) => {
          const via = mcp ? "mcp" : principal.via === "browser" ? "web" : "cli";
          const { rows } = await db.query<{ id: string }>(
            `insert into question(resource_kind,resource_key,title,body,asked_by,asked_via,asked_client,assignee_kind,assignee)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
            [
              input.resource_kind,
              input.resource_key,
              input.title,
              input.body ?? null,
              principal.id,
              via,
              mcp ? (client ?? null) : null,
              to.kind,
              to.assignee,
            ],
          );
          const id = rows[0]?.id;
          if (id === undefined) throw unavailable();
          const row = await load(db, view, id);
          await notify(
            db,
            principal,
            requestId,
            row,
            "asked",
            recipients,
            view.titles,
          );
          await allow(id);
          return detail(principal, db, row, view.titles);
        });
      },
    );
  }

  return {
    /**
     * Of these questions, the ones the principal may see now: the inbox and
     * the notification delivery decide question events with it.
     */
    visibleTo: async (
      principal: Principal,
      ids: readonly string[],
    ): Promise<Set<string>> => {
      if (ids.length === 0) return new Set();
      const view = await seen(principal);
      const { rows } = await pool
        .query<{ id: string }>(
          `select q.id from question q where q.id=any($1::uuid[]) and ${visibleQuestion(2, 3, 4)}`,
          [ids, view.datasets, view.reports, view.pages],
        )
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      return new Set(rows.map(({ id }) => id));
    },
    async list(
      principal: Principal,
      requestId: string,
      input: QuestionListQuery,
    ) {
      return decide(
        principal,
        requestId,
        "describe",
        "question",
        `list:${input.view}`,
        async (allow) => {
          requireReader(principal);
          const view = await seen(principal);
          const [at, id] = input.cursor?.split("_") ?? [null, null];
          const { rows } = await query<QuestionRow>(
            pool,
            `select ${ROW} from question q
            where ${visibleQuestion(1, 2, 3)}
              and ($4::text is null or q.resource_kind=$4) and ($5::text is null or q.resource_key=$5)
              and ($6::text is null or q.status=$6)
              and ($7='all' or ($7='open' and q.status='open') or ($7='asked_by_me' and q.asked_by=$8)
                or ($7='for_me' and ((q.assignee_kind='person' and q.assignee=$8)
                  or (q.assignee_kind='team' and q.assignee=any($9::text[]))
                  or (q.assignee_kind='admins' and $10::boolean))))
              and ($11::timestamptz is null or (q.created_at,q.id)<($11::timestamptz,$12::uuid))
            order by q.created_at desc,q.id desc limit $13`,
            [
              view.datasets,
              view.reports,
              view.pages,
              input.resource_kind ?? null,
              input.resource_key ?? null,
              input.status ?? null,
              input.view,
              principal.kind === "person" ? principal.id : null,
              principal.roles,
              principal.roles.includes("admin"),
              at,
              id,
              input.limit + 1,
            ],
          );
          const page = rows.slice(0, input.limit);
          await allow(undefined, page.length);
          return {
            questions: page.map((row) => summary(principal, row, view.titles)),
            next_cursor:
              rows.length > input.limit ? (page.at(-1)?.cursor ?? null) : null,
          };
        },
      );
    },
    async get(principal: Principal, requestId: string, { id }: { id: string }) {
      return decide(
        principal,
        requestId,
        "describe",
        "question",
        id,
        async (allow) => {
          requireReader(principal);
          const view = await seen(principal);
          const row = await load(pool, view, id);
          const answer = await detail(principal, pool, row, view.titles);
          await allow(id, answer.answers.length);
          return answer;
        },
      );
    },
    /**
     * Verified answers on a metric the caller was already allowed to read
     * (get_metric decided it); none for a visitor or an export renderer.
     */
    verifiedOnMetric: (principal: Principal, key: string) =>
      principal.kind === "anonymous" || principal.page_export
        ? Promise.resolve([])
        : verifiedAnswersOn(pool, principal, "metric", key).catch(
            (cause: unknown) => {
              throw unavailable(cause);
            },
          ),
    create: (principal: Principal, requestId: string, input: QuestionInput) =>
      create(principal, requestId, input),
    /** The MCP ask_question tool: the signed-in person asks, through their agent. */
    async ask(principal: Principal, requestId: string, input: QuestionInput) {
      if (principal.via !== "mcp" || principal.client_id === null)
        return create(principal, requestId, input);
      const { rows } = await pool
        .query<{ name: string | null }>(
          "select name from oauth_client where client_id=$1",
          [principal.client_id],
        )
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      return create(principal, requestId, input, clientLabel(rows[0]?.name));
    },
    async edit(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
      input: QuestionEdit,
    ) {
      return decide(
        principal,
        requestId,
        "edit",
        "question",
        id,
        async (allow) => {
          requireWriter(principal);
          const view = await seen(principal);
          return transaction(async (db) => {
            const row = await load(db, view, id, true);
            if (row.asked_by !== principal.id) throw onlyAuthor("question");
            await db.query(
              `update question set title=coalesce($2,title),body=case when $3 then $4 else body end,updated_at=now() where id=$1`,
              [
                id,
                input.title ?? null,
                input.body !== undefined,
                input.body ?? null,
              ],
            );
            // The verified answer answered the old wording; it is verified again
            // against the new one or not at all.
            await db.query(
              "update answer set verified_at=null,verified_by=null where question_id=$1 and verified_at is not null",
              [id],
            );
            await reopenDocs(db, id);
            await allow();
            return detail(principal, db, await load(db, view, id), view.titles);
          });
        },
      );
    },
    async remove(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
    ) {
      return decide(
        principal,
        requestId,
        "delete",
        "question",
        id,
        async (allow) => {
          requireWriter(principal);
          const view = await seen(principal);
          return transaction(async (db) => {
            const row = await load(db, view, id, true);
            if (!roles(principal, row).admin) throw onlyAdmin();
            await db.query("delete from question where id=$1", [id]);
            await allow();
            return { removed: true as const };
          });
        },
      );
    },
    async answer(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
      body: string,
    ) {
      return decide(
        principal,
        requestId,
        "answer",
        "question",
        id,
        async (allow) => {
          requireWriter(principal);
          await limited(principal, "question_answer", {
            limit: 30,
            what: "posted 30 answers",
            rule: "at most 30 answers an hour per person",
            suggestion:
              "Combine what you have to say in fewer answers, or post the rest later.",
          });
          const view = await seen(principal);
          // Cerbos decides who hears of it before the question's row is locked.
          const before = await load(pool, view, id);
          const recipients = await audience(
            pool,
            principal,
            requestId,
            before,
            [before.asked_by, ...(await assignees(pool, before))],
          );
          return transaction(async (db) => {
            const question = await load(db, view, id, true);
            const { rows } = await db.query<{ id: string }>(
              "insert into answer(question_id,author,body) values($1,$2,$3) returning id",
              [id, principal.id, body],
            );
            const created = rows[0]?.id;
            if (created === undefined) throw unavailable();
            await notify(
              db,
              principal,
              requestId,
              question,
              "answered",
              recipients,
              view.titles,
            );
            await allow(created);
            return detail(principal, db, await load(db, view, id), view.titles);
          });
        },
      );
    },
    async editAnswer(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
      body: string,
    ) {
      return decide(
        principal,
        requestId,
        "edit",
        "answer",
        id,
        async (allow) => {
          requireWriter(principal);
          const view = await seen(principal);
          return transaction(async (db) => {
            const { answer, question } = await loadAnswer(db, view, id, true);
            if (answer.author !== principal.id) throw onlyAuthor("answer");
            // An edited answer is no longer the text that was verified, so the
            // same statement removes the verification.
            await db.query(
              "update answer set body=$2,edited_at=now(),verified_at=null,verified_by=null where id=$1",
              [id, body],
            );
            await reopenDocs(db, question.id);
            await allow();
            return detail(
              principal,
              db,
              await load(db, view, question.id),
              view.titles,
            );
          });
        },
      );
    },
    async removeAnswer(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
    ) {
      return decide(
        principal,
        requestId,
        "delete",
        "answer",
        id,
        async (allow) => {
          requireWriter(principal);
          const view = await seen(principal);
          return transaction(async (db) => {
            const { question } = await loadAnswer(db, view, id, true);
            if (!roles(principal, question).admin) throw onlyAdmin();
            await db.query("delete from answer where id=$1", [id]);
            await reopenDocs(db, question.id);
            await allow();
            return detail(
              principal,
              db,
              await load(db, view, question.id),
              view.titles,
            );
          });
        },
      );
    },
    /** Marks the answer as the answer; any other verified answer of the question stops being one. */
    async verify(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
      verified: boolean,
    ) {
      return decide(
        principal,
        requestId,
        verified ? "verify" : "unverify",
        "answer",
        id,
        async (allow) => {
          requireWriter(principal);
          await limited(principal, "question_verify", {
            limit: 20,
            what: "verified or unverified 20 answers",
            rule: "at most 20 verifications an hour per person",
            suggestion: "Verify the remaining answers later.",
          });
          const view = await seen(principal);
          const earlier = verified
            ? await loadAnswer(pool, view, id)
            : undefined;
          // A refused verify decides nobody: the steward and self-verify
          // refusals run on the unlocked read first, and again under the lock.
          if (earlier !== undefined)
            refuseVerify(
              principal,
              earlier.question,
              earlier.answer,
              id,
              verified,
            );
          const recipients =
            earlier === undefined
              ? []
              : await audience(pool, principal, requestId, earlier.question, [
                  earlier.question.asked_by,
                  earlier.answer.author,
                ]);
          return transaction(async (db) => {
            const { answer, question } = await loadAnswer(db, view, id, true);
            refuseVerify(principal, question, answer, id, verified);
            if (verified) {
              await db.query(
                "update answer set verified_at=null,verified_by=null where question_id=$1 and id<>$2 and verified_at is not null",
                [question.id, id],
              );
              // The mark moved to a different answer, so a gap requested for the
              // old one starts again from none.
              await reopenDocs(db, question.id);
              const { rowCount } = await db.query(
                "update answer set verified_at=now(),verified_by=$2 where id=$1 and verified_at is null",
                [id, principal.id],
              );
              // Verifying an answer that already is the answer changes nothing
              // and notifies nobody again.
              if (rowCount === 1)
                await notify(
                  db,
                  principal,
                  requestId,
                  question,
                  "verified",
                  recipients,
                  view.titles,
                );
            } else {
              await db.query(
                "update answer set verified_at=null,verified_by=null where id=$1",
                [id],
              );
              await reopenDocs(db, question.id);
            }
            await allow();
            return detail(
              principal,
              db,
              await load(db, view, question.id),
              view.titles,
            );
          });
        },
      );
    },
    /** "Belongs in the docs": a gap on a verified question, or a person closing it. */
    async docs(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
      close: boolean,
    ) {
      return decide(
        principal,
        requestId,
        close ? "docs_close" : "docs_request",
        "question",
        id,
        async (allow) => {
          requireWriter(principal);
          const view = await seen(principal);
          return transaction(async (db) => {
            const row = await load(db, view, id, true);
            refuseUnlessSteward(
              principal,
              row,
              close ? "close a docs gap" : "ask for the answer in the docs",
            );
            if (!close && row.status !== "verified")
              throw new ServiceError(
                409,
                "questions.not_verified",
                "Verify an answer before asking for it in the docs.",
                undefined,
                {
                  field: "status",
                  value: row.status,
                  rule: "a docs gap needs a verified answer",
                  suggestion:
                    "Verify one answer with POST /api/v1/answers/{id}/verify first.",
                },
              );
            const from = close ? "requested" : "none";
            if (row.docs_state !== from)
              throw new ServiceError(
                409,
                "questions.docs_state",
                close
                  ? "Only a requested docs gap can be closed."
                  : "This question already has a docs gap.",
                undefined,
                {
                  field: "docs_state",
                  value: row.docs_state,
                  rule: close ? "requested to closed" : "none to requested",
                  suggestion: close
                    ? "Ask for the answer in the docs first."
                    : "Read the gap with GET /api/v1/questions/docs.",
                },
              );
            await db.query(
              close
                ? "update question set docs_state='closed',docs_closed_by=$2,updated_at=now() where id=$1"
                : "update question set docs_state='requested',updated_at=now() where id=$1",
              close ? [id, principal.id] : [id],
            );
            await allow();
            return detail(principal, db, await load(db, view, id), view.titles);
          });
        },
      );
    },
    /** Requested docs gaps the caller can see, with the verified answer text. */
    async docsGaps(principal: Principal, requestId: string) {
      return decide(
        principal,
        requestId,
        "describe",
        "question",
        "docs",
        async (allow) => {
          requireReader(principal);
          const view = await seen(principal);
          const { rows } = await query<QuestionRow & { answer: string }>(
            pool,
            `select ${ROW},a.body as answer from question q join answer a on a.question_id=q.id and a.verified_at is not null
            where q.docs_state='requested' and ${visibleQuestion(1, 2, 3)} order by q.updated_at,q.id limit 500`,
            [view.datasets, view.reports, view.pages],
          );
          await allow(undefined, rows.length);
          const section: Record<Kind, (key: string) => string> = {
            metric: (key) => `The Definition or When to use of metric ${key}`,
            dataset: (key) => `The description of dataset ${key}`,
            report: (key) =>
              `The description of report ${key} in apps/_meta.yaml`,
            page: (key) => `The text of page ${key}`,
          };
          return docsGapShape.parse({
            gaps: rows.map((row) => ({
              question_id: row.id,
              resource: resourceOf(row, view.titles),
              question: row.title,
              answer: row.answer,
              suggested_section: section[row.resource_kind](row.resource_key),
              requested_at: row.updated_at.toISOString(),
              trailer: `Answers-question: ${row.id}`,
            })),
          });
        },
      );
    },
    /**
     * The verified answers on one resource the caller may see, newest first:
     * the Overview tab and "Answered before". A hidden resource answers
     * like a missing one.
     */
    async answersOn(
      principal: Principal,
      requestId: string,
      input: { resource_kind: Kind; resource_key: string },
    ) {
      return decide(
        principal,
        requestId,
        "describe",
        "question",
        "answers:resource",
        async (allow) => {
          requireReader(principal);
          const view = await seen(
            principal,
            input.resource_kind === "page" ? "always" : "never",
          );
          await resource(view, input.resource_kind, input.resource_key);
          const answers = await verifiedAnswersOn(
            pool,
            principal,
            input.resource_kind,
            input.resource_key,
            RESOURCE_ANSWER_LIMIT,
          ).catch((cause: unknown) => {
            throw unavailable(cause);
          });
          await allow(undefined, answers.length);
          return resourceAnswersShape.parse({ answers });
        },
      );
    },
    /** Counts for a resource's header chip, or the caller's own Home counts. */
    async summary(
      principal: Principal,
      requestId: string,
      input: { resource_kind?: Kind; resource_key?: string },
    ) {
      const subject =
        input.resource_kind && input.resource_key !== undefined
          ? "summary:resource"
          : "summary:home";
      return decide(
        principal,
        requestId,
        "describe",
        "question",
        subject,
        async (allow) => {
          requireReader(principal);
          const view = await seen(
            principal,
            input.resource_kind === "page"
              ? "always"
              : input.resource_kind === undefined
                ? "if_any"
                : "never",
          );
          if (input.resource_kind && input.resource_key !== undefined) {
            await resource(view, input.resource_kind, input.resource_key);
            const { rows } = await query<{ status: string; count: number }>(
              pool,
              "select status,count(*)::int as count from question where resource_kind=$1 and resource_key=$2 group by status",
              [input.resource_kind, input.resource_key],
            );
            await allow();
            const count = (status: string) =>
              rows.find((row) => row.status === status)?.count ?? 0;
            return {
              open: count("open"),
              answered: count("answered"),
              verified: count("verified"),
            };
          }
          const { rows } = await query<{
            for_me_open: number;
            asked_by_me_open: number;
          }>(
            pool,
            `select count(*) filter (where (q.assignee_kind='person' and q.assignee=$4)
              or (q.assignee_kind='team' and q.assignee=any($5::text[])) or (q.assignee_kind='admins' and $6::boolean))::int as for_me_open,
            count(*) filter (where q.asked_by=$4)::int as asked_by_me_open
            from question q where q.status='open' and ${visibleQuestion(1, 2, 3)}`,
            [
              view.datasets,
              view.reports,
              view.pages,
              principal.kind === "person" ? principal.id : null,
              principal.roles,
              principal.roles.includes("admin"),
            ],
          );
          await allow();
          return {
            for_me_open: rows[0]?.for_me_open ?? 0,
            asked_by_me_open: rows[0]?.asked_by_me_open ?? 0,
          };
        },
      );
    },
  };
}

export type Questions = ReturnType<typeof createQuestions>;
