import { session } from "../access/principal.js";
import { isDeepStrictEqual } from "node:util";
import { requireOAuthGrant } from "./admin-action.js";
import { grantShape } from "../access/database-access.js";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { connectionEnded } from "../auth/revocation.js";
import { ServiceError, notFound, unavailable } from "./query.js";
import { passwordLinkIssuer } from "./password-links.js";
import { createPauses, type Pausables } from "./access-pauses.js";
import {
  createAccessPreview,
  SELF_CHECK,
  selfRefusal,
  untold,
} from "./access-sensitive.js";
import { changeStandings, createAppRights } from "./app-rights.js";

const fields = grantShape.shape;
export const accessChange = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("create"),
      email: z.string().optional(),
      domain: z.string().optional(),
      idp_group: z.string().optional(),
      provider: z.string(),
      ...fields,
    }),
    z.strictObject({
      kind: z.literal("update"),
      id: z.uuid(),
      revision: z.string().regex(/^[1-9][0-9]*$/),
      ...fields,
    }),
    z.strictObject({
      kind: z.literal("revoke"),
      id: z.uuid(),
      revision: z.string().regex(/^[1-9][0-9]*$/),
    }),
    z.strictObject({
      kind: z.literal("suspend"),
      person_id: z.string(),
      reason: z.string(),
    }),
    z.strictObject({ kind: z.literal("unsuspend"), person_id: z.string() }),
  ])
  .meta({ id: "AccessChange" });
export const assignmentShape = z
  .object({
    id: z.uuid(),
    email: z.string().nullable(),
    domain: z.string().nullable(),
    idp_group: z.string().nullable(),
    provider: z.string(),
    ...fields,
    state: z.enum(["pending", "active", "revoked"]),
    revision: z.string(),
    created_by: z.string(),
    created_at: z.string(),
    expires_at: z.string().nullable(),
    accepted_at: z.string().nullable(),
    revoked_at: z.string().nullable(),
  })
  .meta({ id: "AccessAssignment" });
export const accessResult = z
  .object({
    applied: z.literal(true),
    actor: z.string(),
    affected_count: z.number().int().min(0).max(2),
    changes: z.array(
      z.object({
        kind: z.enum(["access_assignment", "person"]),
        id: z.string(),
        revision: z.string().optional(),
      }),
    ),
    diff: z.object({
      before: z.json().nullable(),
      after: z.json(),
      related: z.array(
        z.object({ before: z.json().nullable(), after: z.json() }),
      ),
    }),
    assignment: assignmentShape.optional(),
    person: z.object({ id: z.string(), banned: z.boolean() }).optional(),
    email_sent: z.literal(false).optional(),
    delivery: z.literal("manual").optional(),
    sign_in_url: z.string().optional(),
    /** What was saved and will not do what it looks like it does. */
    warnings: z.array(z.string()).optional(),
  })
  .meta({ id: "AccessResult" });
export const assignmentsResult = z
  .object({
    assignments: z.array(assignmentShape),
    next_cursor: z.string().nullable(),
  })
  .meta({ id: "AccessAssignments" });

function databaseError(
  error: unknown,
  input?: unknown,
  resourceId?: string,
): ServiceError {
  const parsed = z
    .object({ code: z.string(), constraint: z.string().optional() })
    .safeParse(error);
  if (!parsed.success) return unavailable(error);
  const { code, constraint } = parsed.data;
  // A NUL is a control character that Postgres refuses before any constraint.
  if (
    constraint === "paused_reason_check" ||
    (resourceId === "pause" && code === "22021")
  )
    return new ServiceError(
      400,
      "invalid_body",
      "The database refused this reason.",
      undefined,
      {
        field: "reason",
        rule: "one line of plain text, at most 200 characters",
        suggestion:
          "Use a short line, such as Looking into double orders, or leave it out.",
      },
    );
  if (constraint === "curation_person_check")
    return new ServiceError(
      403,
      "access.person_required",
      "Use a live original person sign-in.",
      undefined,
      {
        field: "credential",
        rule: "a live original admin sign-in",
        suggestion: "Sign in again as an admin.",
      },
    );
  if (constraint === "team_alert_editor_unknown_team")
    return new ServiceError(
      400,
      "alert_editors.unknown_team",
      "Choose a team with active members or an existing editor set.",
      undefined,
      {
        field: "role",
        rule: "A new editor set requires an active team",
        suggestion: "List the teams and choose one with active members.",
      },
    );
  if (constraint === "team_alert_editor_not_member")
    return new ServiceError(
      400,
      "alert_editors.not_member",
      "Every editor must belong to the team.",
    );
  if (constraint === "team_alert_editor_revision")
    return new ServiceError(
      409,
      "access.stale_revision",
      "Read the alert editors and use their current revision.",
    );
  if (constraint?.startsWith("team_alert_editor"))
    return new ServiceError(
      400,
      "invalid_body",
      "Use at most 20 distinct team members as editors.",
      undefined,
      {
        field: "people",
        rule: "at most 20 distinct current members",
        suggestion: "Choose up to 20 current members, each once.",
      },
    );
  if (constraint === "team_home_revision_check")
    return new ServiceError(
      409,
      "access.stale_revision",
      "The home changed.",
      undefined,
      {
        field: "revision",
        value: z.object({ revision: z.string() }).safeParse(input).data
          ?.revision,
        rule: "revision matches the current home",
        suggestion: "Read the home and submit its current revision.",
      },
    );
  if (constraint?.startsWith("team_home")) {
    const supplied = z
      .object({
        role: z.string(),
        heading: z.string().nullable().optional(),
        items: z.array(z.unknown()).optional(),
      })
      .safeParse(input).data;
    return new ServiceError(
      400,
      "curation.invalid_home",
      "The database refused this home.",
      undefined,
      {
        field: constraint.includes("heading")
          ? "heading"
          : constraint.includes("role")
            ? "role"
            : "items",
        value: constraint.includes("heading")
          ? (supplied?.heading ?? undefined)
          : constraint.includes("role")
            ? supplied?.role
            : supplied?.items?.length,
        rule: "a valid heading and at most 50 unique ordered targets",
        suggestion:
          "Use a nonblank heading of 1-80 characters or null and at most 50 unique valid targets.",
      },
    );
  }
  if (
    constraint?.startsWith("metric_owner_") ||
    constraint?.startsWith("person_title_")
  ) {
    const field = constraint === "person_title_title_check" ? "title" : "email";
    const supplied = z
      .object({
        email: z.string().nullable().optional(),
        title: z.string().optional(),
      })
      .safeParse(input).data;
    return new ServiceError(
      400,
      "invalid_body",
      "The database refused this owner or title.",
      undefined,
      {
        field,
        value: supplied?.[field] ?? undefined,
        rule:
          field === "title"
            ? "a nonblank title of 1-80 characters without controls"
            : "a valid email address without whitespace",
        suggestion:
          field === "title"
            ? "Use a title such as Finance lead."
            : "Use an address such as person@example.com.",
      },
    );
  }
  if (constraint === "password_link_other_provider")
    return new ServiceError(
      409,
      "access.password_other_provider",
      "This address signs in with another provider.",
      undefined,
      {
        field: "email",
        rule: "only a person who signs in with a password gets a link",
        suggestion:
          "Let the person sign in with their provider, or ask a maintainer to move them.",
      },
    );
  if (constraint === "password_link_no_assignment")
    return new ServiceError(
      409,
      "access.password_no_assignment",
      "No live assignment lets this address sign in with a password.",
      undefined,
      {
        field: "email",
        rule: "an active assignment or pending invitation for provider password",
        suggestion:
          "Invite the address first: mb access invitations create --email ADDRESS --provider password --role viewer",
      },
    );
  if (constraint === "access_self_suspend_check")
    return new ServiceError(
      409,
      "access.self_suspend",
      "Ask another admin to suspend you.",
      undefined,
      {
        field: "person_id",
        rule: "another person performs suspension",
        suggestion: "Ask another admin to suspend this person.",
      },
    );
  if (constraint === "access_last_admin_check")
    return new ServiceError(
      409,
      "access.last_admin",
      "Keep an active direct admin.",
      undefined,
      {
        field: "roles",
        rule: "at least one active direct admin",
        suggestion:
          "Grant another verified person admin before removing this admin.",
      },
    );
  if (constraint === "access_revision_check")
    return new ServiceError(
      409,
      "access.stale_revision",
      "The assignment changed.",
      undefined,
      {
        field: "revision",
        rule: "revision matches the current assignment",
        suggestion: "Read the assignment and submit its current revision.",
      },
    );
  if (code === "23505")
    return new ServiceError(
      409,
      "access.assignment_exists",
      "A live assignment already matches this provider and identity.",
      undefined,
      {
        field: "matcher",
        rule: "one live assignment per matcher and provider",
        suggestion: "Read and update the existing assignment.",
      },
    );
  if (code === "P0002" && resourceId === "curation_change")
    return new ServiceError(
      409,
      "curation.item_replaced",
      "A saved item is no longer in this team home.",
      undefined,
      {
        field: "items",
        rule: "kept item IDs belong to the current team home",
        suggestion: "Read the team home again and add the item by name.",
      },
    );
  if (code === "P0002") return notFound("access.target_unavailable");
  if (["23514", "23502", "22023", "22003"].includes(code))
    return new ServiceError(
      400,
      "invalid_body",
      "The database refused this access change.",
      undefined,
      {
        field:
          constraint === "user_ban_reason_check"
            ? "reason"
            : (constraint ?? "change"),
        rule: constraint ?? "access change constraints",
        suggestion:
          constraint === "user_ban_reason_check"
            ? 'Supply a nonempty suspension reason, for example "Access review".'
            : "Use one valid matcher, provider, nonempty snake_case roles and attributes that are each a string array or one number, at most 9007199254740991 either way.",
      },
    );
  return unavailable(error);
}
const forbidden = () =>
  new ServiceError(
    403,
    "forbidden",
    "Use a live original person sign-in with the required admin permission.",
    undefined,
    {
      field: "permission",
      rule: "a person with admin permission",
      suggestion: "Ask an administrator to sign in.",
    },
  );

export function createPersonAccess(deps: {
  pool: Pool;
  authorizer: Authorizer;
  baseUrl: URL;
}) {
  async function run<T, Input>(
    principal: Principal,
    requestId: string,
    resourceId:
      | "change"
      | "change_preview"
      | "assignments"
      | "invitations"
      | "curation_change"
      | "curation_read"
      | "metric_owner"
      | "metric_follow"
      | "metric_read"
      | "metric_follows"
      | "person_title"
      | "password_link"
      | "pauses"
      | "pause",
    prepare: (person: Principal) => Input | Promise<Input>,
    work: (
      client: PoolClient,
      person: Principal,
      sessionId: string,
      channel: string,
      input: Input,
    ) => Promise<T>,
    manage = true,
  ): Promise<T> {
    const metricPeople = [
      "metric_owner",
      "metric_follow",
      "metric_read",
      "metric_follows",
      "person_title",
    ].includes(resourceId);
    const curation = resourceId.startsWith("curation_") || metricPeople;
    const write = [
      "change",
      "password_link",
      "pause",
      "curation_change",
      "metric_owner",
      "metric_follow",
      "person_title",
    ].includes(resourceId);
    const refusePerson = () =>
      curation
        ? new ServiceError(
            403,
            "access.person_required",
            "Use your own live browser session or fixed mb-cli person sign-in.",
            undefined,
            {
              field: "credential",
              value: principal.kind,
              rule: "a live person sign-in",
              suggestion: "Sign in as a person with metrics:read.",
            },
          )
        : forbidden();
    const connection = principal.connection;
    const sessionId = session(principal);
    const channel = connection?.kind === "session" ? "web" : "cli";
    let decisionRoles = principal.roles;
    let input: Input;
    let decided: z.infer<typeof grantShape>;
    const recordRefusal = (
      database: Pick<Pool, "query">,
      refusal: ServiceError,
    ) =>
      database.query(
        metricPeople
          ? "select metric_people_refusal($1,$2,$3,$4,$5,$6,$7,$8,$9)"
          : curation
            ? "select curation_refusal($1,$2,$3,$4,$5,$6,$7,$8,$9)"
            : "select access_refusal($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [
          principal.id,
          principal.kind === "person" ? sessionId : null,
          principal.kind === "person" ? channel : principal.via,
          principal.client_id,
          requestId,
          refusal.code,
          principal.kind,
          decisionRoles,
          resourceId,
        ],
      );
    try {
      if (curation && (manage || write) && principal.impersonation)
        throw new ServiceError(
          403,
          "access.impersonation_read_only",
          "Curation is read only while impersonating.",
          undefined,
          {
            field: "credential",
            value: "impersonation",
            rule: "impersonation only reads resolved homes",
            suggestion: "Exit impersonation first.",
          },
        );
      if (
        principal.kind !== "person" ||
        connection === undefined ||
        sessionId === null ||
        !(
          (principal.via === "browser" && connection.kind === "session") ||
          (principal.via === "api" && connection.kind === "oauth")
        )
      )
        throw refusePerson();
      requireOAuthGrant(principal, refusePerson, {
        write: write && resourceId !== "metric_follow",
        curation,
        area:
          resourceId === "metric_owner"
            ? "owners"
            : resourceId === "person_title"
              ? "titles"
              : undefined,
        baseUrl: deps.baseUrl,
        scope: "access:write",
      });
      const live = await deps.pool.query<{ grant: unknown }>(
        'select access_person(id) as grant from "user" where id=$1 and not banned',
        [principal.id],
      );
      if (!live.rows[0]) throw refusePerson();
      decided = grantShape.parse(live.rows[0].grant);
      const person = { ...principal, ...decided };
      decisionRoles = person.roles;
      const [allowed] =
        (curation && !manage && !write) || (metricPeople && !manage)
          ? [true]
          : await deps.authorizer.authorize(
              person,
              // A preview says what a change does, to those who may make it.
              write || resourceId === "change_preview"
                ? "manage_access"
                : "read_access",
              [{ kind: "admin", id: "access", attr: {} }],
            );
      if (!allowed)
        throw curation
          ? new ServiceError(
              403,
              "access.admin_required",
              "An admin must manage curation.",
              undefined,
              {
                field: "permission",
                value: person.roles.join(" "),
                rule: "admin/read_access or admin/manage_access",
                suggestion: "Ask an admin to sign in.",
              },
            )
          : forbidden();
      input = await prepare(person);
    } catch (error) {
      const refusal =
        error instanceof ServiceError ? error : unavailable(error);
      await recordRefusal(deps.pool, refusal).catch((cause: unknown) => {
        throw unavailable(cause);
      });
      throw refusal;
    }
    const client = await deps.pool.connect().catch((error: unknown) => {
      throw unavailable(error);
    });
    try {
      await client.query(
        ["curation_read", "metric_read", "metric_follows"].includes(resourceId)
          ? "begin isolation level repeatable read"
          : "begin",
      );
      if (write && resourceId !== "metric_follow")
        await client.query("select lock_access_state()");
      // A revocation waits for this, so it is later than the link made here and
      // ends it (password_link_live), or comes first and is read below.
      if ((curation && write) || resourceId === "password_link")
        await client.query(
          `select u.id from "user" u join session s on s.user_id=u.id
          where u.id=$1 and s.id=$2 for share of u,s`,
          [principal.id, sessionId],
        );
      await client.query("savepoint access_work");
      try {
        const live = await client.query<{ grant: unknown }>(
          `select access_person(u.id) as grant from "user" u join session s on s.user_id=u.id
          where u.id=$1 and s.id=$2 and s.expires_at > clock_timestamp() and not u.banned
          and ($3::boolean or not exists(select from access_impersonation where target_session_id=s.id))`,
          [principal.id, sessionId, curation && !manage && !write],
        );
        const row = live.rows[0];
        if (!row) throw refusePerson();
        if (
          connection.kind === "oauth" &&
          (connection.expiresAt <= Date.now() ||
            (
              await client.query(
                "select 1 from oauth_client where client_id=$1 and disabled is not true",
                [connection.id],
              )
            ).rowCount !== 1 ||
            (await connectionEnded(
              client,
              {
                userId: principal.id,
                clientId: connection.id,
                sessionId,
                consentRequired: false,
              },
              new Date(connection.issuedAt),
            )))
        )
          throw refusePerson();
        const person = { ...principal, ...grantShape.parse(row.grant) };
        decisionRoles = person.roles;
        if (!isDeepStrictEqual(decided, grantShape.parse(row.grant)))
          throw refusePerson();
        const result = await work(client, person, sessionId, channel, input);
        await client.query("set constraints all immediate");
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback to savepoint access_work");
        const refusal =
          error instanceof ServiceError
            ? error
            : z.object({ constraint: z.literal(SELF_CHECK) }).safeParse(error)
                  .success
              ? await selfRefusal(client, principal.id)
              : databaseError(error, input, resourceId);
        await recordRefusal(client, refusal);
        await client.query("commit");
        throw refusal;
      }
    } catch (error) {
      await client.query("rollback");
      throw error instanceof ServiceError ? error : unavailable(error);
    } finally {
      client.release();
    }
  }
  return run;
}

/**
 * An assigned value is a list or a number. Under one name as both, somebody who
 * matches both assignments has no value, so the one who assigns it is told.
 */
async function kindClashes(client: PoolClient, assignment: string) {
  const { rows } = await client.query<{ name: string; others: string }>(
    `select mine.key as name,string_agg(other.id::text,', ' order by other.id::text) as others
     from access_assignment a cross join lateral jsonb_each(a.attributes) mine
     join access_assignment other on other.id<>a.id and other.state<>'revoked'
       and other.attributes ? mine.key
       and jsonb_typeof(other.attributes->mine.key)<>jsonb_typeof(mine.value)
       -- Nobody matches two different addresses. Null where one is a domain or a group.
       and (public.access_fold(other.email)<>public.access_fold(a.email)) is not true
     where a.id=$1 and a.state<>'revoked' group by mine.key order by mine.key`,
    [assignment],
  );
  return rows.map(
    ({ name, others }) =>
      `${name} is a list in one assignment and a number in another (${others}). Somebody both match has no value for it, and a rule that needs it refuses them.`,
  );
}

export function createAccessManagement(
  deps: Parameters<typeof createPersonAccess>[0] & {
    /** Whether stack.yml declares password sign-in. */
    password?: boolean;
    /** What the project declares that can be paused. */
    pausable?: Pausables;
  },
) {
  const run = createPersonAccess(deps);
  const {
    apps = [],
    connections = [],
    actions = [],
    roles = () => Promise.resolve([]),
    most,
  } = deps.pausable ?? {};
  const rights = createAppRights({ ...deps, apps, roles, most });
  const preview = createAccessPreview({ apps, roles, rights });
  const parsedChange = (body: unknown) => {
    const parsed = accessChange.safeParse(body);
    if (!parsed.success)
      throw new ServiceError(
        400,
        "invalid_body",
        "Send a documented typed access change.",
        undefined,
        {
          field: "change",
          rule: "a typed access change",
          suggestion:
            "Use create, update, revoke, suspend or unsuspend with their required fields.",
        },
      );
    return parsed.data;
  };
  /**
   * What the person who makes the change, and where they gain by it each other
   * administrator, may do before and after it. Null where nothing is guarded, or where the
   * database would not make the change: it then refuses the change itself in its own words.
   */
  const answered = async (
    principal: Principal,
    requestId: string,
    change: z.infer<typeof accessChange>,
  ) => {
    // Nobody suspends themselves, and who is suspended makes no change.
    if (
      !rights.guards ||
      change.kind === "suspend" ||
      change.kind === "unsuspend"
    )
      return null;
    const found = await deps.pool
      .query<{ standing: unknown }>(
        "select access_change_standing($1,$2,$3,$4,$5,$6) as standing",
        [
          principal.id,
          session(principal),
          principal.connection?.kind === "session" ? "web" : "cli",
          principal.client_id,
          requestId,
          JSON.stringify(change),
        ],
      )
      .catch(() => null);
    return found === null
      ? null
      : JSON.stringify(
          await rights.answers(
            principal.id,
            changeStandings.parse(found.rows[0]?.standing),
          ),
        );
  };
  /**
   * The change, what it does to its maker, and which roles give a sensitive permission,
   * read now and with the change's own roles and values. That is null, and what the
   * database was last told stands, where the caller declares no project, and for a
   * suspension and a revoke: they give no role, are often urgent, and must not wait on
   * a reading of every role and holder.
   */
  const prepared = async (
    principal: Principal,
    requestId: string,
    body: unknown,
  ) => {
    const change = parsedChange(body);
    const [sensitive, answers] = await Promise.all([
      deps.pausable === undefined ||
      change.kind === "suspend" ||
      change.kind === "revoke"
        ? null
        : rights
            .sensitive("roles" in change ? change : undefined)
            .then((read) => JSON.stringify(read)),
      answered(principal, requestId, change),
    ]);
    return { change, sensitive, answers };
  };
  return {
    ...createPauses(
      run,
      { apps, connections, actions, roles },
      deps.authorizer,
      rights,
    ),
    /** Tells the database which roles give a sensitive permission. The api does it at start. */
    readSensitive: async () => {
      await deps.pool.query("select access_sensitive_set($1,true)", [
        JSON.stringify(await rights.sensitive()),
      ]);
    },
    preview: async (principal: Principal, requestId: string, body: unknown) =>
      preview.explain(
        await run(
          principal,
          requestId,
          "change_preview",
          () => prepared(principal, requestId, body),
          async (
            client,
            _person,
            sessionId,
            channel,
            { change, sensitive, answers },
          ) => {
            const found = await preview.draw(client, [
              principal.id,
              sessionId,
              channel,
              principal.client_id,
              requestId,
              JSON.stringify(change),
              sensitive,
              answers,
            ]);
            await client.query("select access_read($1,$2,$3,$4,$5,$6)", [
              principal.id,
              sessionId,
              channel,
              principal.client_id,
              requestId,
              "change_preview",
            ]);
            return found;
          },
        ),
      ),
    passwordLink: passwordLinkIssuer(run, {
      baseUrl: deps.baseUrl,
      password: deps.password === true,
    }),
    change: (principal: Principal, requestId: string, body: unknown) =>
      run(
        principal,
        requestId,
        "change",
        () => prepared(principal, requestId, body),
        async (
          client,
          _person,
          sessionId,
          channel,
          { change, sensitive, answers },
        ) => {
          const read = async (everyone: boolean) =>
            (
              await client.query<{ fresh: boolean }>(
                "select access_sensitive_set($1,$2) as fresh",
                [sensitive, everyone],
              )
            ).rows[0]?.fresh === true;
          const fresh = sensitive !== null && (await read(false));
          const { rows } = await client.query<{ result: unknown }>(
            "select access_apply_answered($1,$2,$3,$4,$5,$6,$7) as result",
            [
              principal.id,
              sessionId,
              channel,
              principal.client_id,
              requestId,
              JSON.stringify(change),
              answers,
            ],
          );
          // What the change brought is recorded as its own by now; the rest is the reading's.
          if (fresh) await read(true);
          const result = accessResult
            .pick({ assignment: true, person: true })
            .parse(rows[0]?.result);
          const evidence = await client.query<{
            before: z.infer<typeof accessResult>["diff"]["before"];
            after: z.infer<typeof accessResult>["diff"]["after"];
            changed: boolean;
          }>(
            `select "before", "after", case when $3 in ('suspend','unsuspend') then
             "before"->>'banned' is distinct from "after"->>'banned'
             else "before"->>'revision' is distinct from "after"->>'revision' end as changed
             from audit_event where request_id=$1 and action=$2 and principal_id=$4 order by id desc limit 1`,
            [requestId, `access_${change.kind}`, change.kind, principal.id],
          );
          const event = evidence.rows[0];
          if (!event)
            throw new Error(
              "Committed access change requires transactional audit evidence",
            );
          const expired = await client.query<{
            id: string;
            revision: string;
            before: z.infer<typeof accessResult>["diff"]["before"];
            after: z.infer<typeof accessResult>["diff"]["after"];
          }>(
            `select a.id::text,a.revision::text,e."before",to_jsonb(a) as "after"
             from audit_event e join access_assignment a on a.id::text=e.resource_id
             where e.request_id=$1 and e.action='access_expire' and e.principal_id=$2 order by e.id`,
            [requestId, principal.id],
          );
          const target = result.assignment ?? result.person;
          if (!target) throw new Error("Access change requires a target");
          const metadata = {
            applied: true as const,
            actor: principal.id,
            affected_count: (event.changed ? 1 : 0) + expired.rows.length,
            diff: {
              before: event.before,
              after: event.after,
              related: expired.rows.map(({ before, after }) => ({
                before,
                after,
              })),
            },
            changes: [
              ...expired.rows.map(({ id, revision }) => ({
                kind: "access_assignment" as const,
                id,
                revision,
              })),
              ...(event.changed
                ? [
                    {
                      kind: result.assignment
                        ? ("access_assignment" as const)
                        : ("person" as const),
                      id: target.id,
                      ...(result.assignment
                        ? { revision: result.assignment.revision }
                        : {}),
                    },
                  ]
                : []),
            ],
          };
          const warnings = [
            ...(result.assignment
              ? await kindClashes(client, result.assignment.id)
              : []),
            ...(await untold(client, apps, requestId)),
          ];
          const told = {
            ...metadata,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
          return result.assignment?.state === "pending"
            ? {
                ...result,
                ...told,
                email_sent: false as const,
                delivery: "manual" as const,
                sign_in_url: `${deps.baseUrl.origin}/sign-in`,
              }
            : { ...result, ...told };
        },
      ),
    list: (
      principal: Principal,
      requestId: string,
      invitations: boolean,
      query: unknown,
    ) =>
      run(
        principal,
        requestId,
        invitations ? "invitations" : "assignments",
        () => {
          const parsed = z
            .strictObject({
              cursor: z.uuid().optional(),
              limit: z.coerce.number().int().min(1).max(200).default(50),
            })
            .safeParse(query);
          if (!parsed.success)
            throw new ServiceError(
              400,
              "invalid_body",
              "Use a limit from 1 to 200 and the previous cursor.",
            );
          return parsed.data;
        },
        async (client, _person, sessionId, channel, query) => {
          const { rows } = await client.query<{ assignment: unknown }>(
            `select to_jsonb(a) || jsonb_build_object('revision',a.revision::text) as assignment from access_assignment a
        where ($1::uuid is null or id > $1) and (not $2::boolean or state='pending') order by id limit $3`,
            [query.cursor ?? null, invitations, query.limit + 1],
          );
          const assignments = rows.map((row) =>
            assignmentShape.parse(row.assignment),
          );
          await client.query("select access_read($1,$2,$3,$4,$5,$6)", [
            principal.id,
            sessionId,
            channel,
            principal.client_id,
            requestId,
            invitations ? "invitations" : "assignments",
          ]);
          return {
            assignments: assignments.slice(0, query.limit),
            next_cursor:
              assignments.length > query.limit
                ? (assignments[query.limit - 1]?.id ?? null)
                : null,
          };
        },
      ),
  };
}
export type AccessManagement = ReturnType<typeof createAccessManagement>;
