import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { viaMbCli, type Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { LIMITS_WRITE_SCOPE } from "../auth/scopes.js";
import { requireOAuthGrant } from "../services/admin-action.js";
import { ServiceError, unavailable } from "../services/query.js";
import { allowedToAsk } from "./allowed.js";
import { ASK_PROVIDERS, type AskSettings } from "./settings.js";

// The limits of AI spend and what has been spent against them (decision 10).
// The database holds the limits, refuses an amount outside the bounds and
// writes each change to the audit; this decides who may read and change them.

const money = z.int().nonnegative().describe("Integer micro-dollars.");
const limit = z
  .int()
  .nullable()
  .describe(
    "Integer micro-dollars from 0 (off) to 10000000000 (USD 10,000), or null for no limit.",
  );
const line = z.object({
  limit_micro_usd: limit,
  spent_micro_usd: money,
  resets_at: z.iso.datetime().describe("When it starts again, in UTC."),
});

const projectLine = line.extend({
  search_spent_micro_usd: money.describe(
    "What the embeddings of search queries came to, part of spent_micro_usd.",
  ),
  search_limit_micro_usd: limit.describe(
    "Search's share, a fifth of the limit, in micro-dollars: at it a search matches on words and questions go on. Null where there is no limit.",
  ),
});

export const askOwnUseShape = line
  .extend({
    questions: z.int().nonnegative(),
    provider: z
      .enum(ASK_PROVIDERS)
      .nullable()
      .describe(
        "Who your question would go to. Null where none can be asked: no policy lets you, or the project holds no key.",
      ),
  })
  .meta({ id: "AskUse" });

export const askLimitsShape = z
  .object({
    project: z.object({ day: projectLine, month: projectLine }),
    person_month: z
      .object({ limit_micro_usd: limit })
      .describe("What each person without a line of their own may spend."),
    people: z.array(
      z.object({
        email: z.string(),
        own_limit: z
          .boolean()
          .describe("Whether this person has a line of their own."),
        limit_micro_usd: limit,
        spent_micro_usd: money,
        questions: z.int().nonnegative(),
        marked_right: z.int().nonnegative(),
      }),
    ),
  })
  .meta({ id: "AskLimits" });

const email = z.string().min(3).max(320);
export const askLimitChangeInput = z
  .strictObject({
    project_day_micro_usd: limit.optional(),
    project_month_micro_usd: limit.optional(),
    person_month_micro_usd: limit.optional(),
    people: z
      .array(
        z.union([
          z.strictObject({ email, month_micro_usd: limit }),
          z.strictObject({ email, default: z.literal(true) }),
        ]),
      )
      .max(100)
      .optional()
      .describe(
        'A named person\'s own line; {"email", "default": true} removes it.',
      ),
  })
  .meta({ id: "AskLimitChange" });

type Change = {
  scope: "project_day" | "project_month" | "person_month";
  person_id: string | null;
  micro_usd?: number | null;
  remove?: true;
};

const READ = `with observed as (select clock_timestamp() as at),
  since as (select public.ask_in_search_since(at,'day') as day,
    public.ask_in_search_since(at,'month') as month from observed)
  select public.ask_in_search_project_spent(since.day)::text as day_spent,
    public.ask_in_search_project_spent(since.month)::text as month_spent,
    public.ask_in_search_search_spent(since.day)::text as day_search,
    public.ask_in_search_search_spent(since.month)::text as month_search,
    ((since.day at time zone 'UTC') + interval '1 day') at time zone 'UTC' as day_resets,
    ((since.month at time zone 'UTC') + interval '1 month') at time zone 'UTC' as month_resets,
    since.month as month_start
  from since`;
const DEFAULTS =
  "select scope, micro_usd::text as micro_usd from public.ask_in_search_limit where person_id is null";
const PEOPLE = `with spent as (select person_id,
    sum(coalesce(cost_micro_usd,hold_micro_usd))::text as spent,
    count(*)::int as questions,
    (count(*) filter (where marked_right))::int as marked_right
  from public.ask_in_search_use where at >= $1 group by person_id)
  select u.email, l.person_id is not null as own_limit,
    l.micro_usd::text as micro_usd, coalesce(s.spent,'0') as spent,
    coalesce(s.questions,0) as questions, coalesce(s.marked_right,0) as marked_right
  from public."user" u
  left join public.ask_in_search_limit l on l.person_id = u.id
  left join spent s on s.person_id = u.id
  where l.person_id is not null or s.person_id is not null
  order by coalesce(s.spent,'0')::bigint desc, u.email`;
const OWN = `with since as (select public.ask_in_search_since(clock_timestamp(),'month') as month)
  select coalesce(sum(coalesce(u.cost_micro_usd,u.hold_micro_usd)),0)::text as spent,
    count(u.id)::int as questions,
    ((since.month at time zone 'UTC') + interval '1 month') at time zone 'UTC' as resets
  from since left join public.ask_in_search_use u
    on u.person_id = $1 and u.at >= since.month
  group by since.month`;
const OWN_LIMIT = `select micro_usd::text as micro_usd from public.ask_in_search_limit
  where person_id = $1 or (person_id is null and scope = 'person_month')
  order by person_id nulls last limit 1`;

const amount = (value: string | null) =>
  value === null ? null : Number(value);

function forbidden() {
  return new ServiceError(
    403,
    "ask_in_search.admin_required",
    "A person who manages access must sign in to manage these limits.",
    undefined,
    {
      field: "permission",
      rule: "admin/manage_access and a person",
      suggestion: "Ask an administrator to change the limit.",
    },
  );
}

const invalid = (field: string, rule: string, suggestion: string) =>
  new ServiceError(400, "invalid_body", rule, undefined, {
    field,
    rule,
    suggestion,
  });

/** What the database refused to apply, or null for a failure of its own. */
function databaseRefusal(error: unknown) {
  const constraint =
    error instanceof Error && "constraint" in error
      ? error.constraint
      : undefined;
  if (constraint === "ask_in_search_admin_check") return forbidden();
  if (constraint === "ask_in_search_limit_amount_check")
    return invalid(
      "micro_usd",
      "A limit is from 0 to 10000000000 micro-dollars (USD 10,000), or null.",
      "Use an amount up to 10000000000, or null for no limit.",
    );
  return null;
}

type Dependencies = {
  pool: Pool;
  authorizer: Authorizer;
  audit: AuditLog;
  baseUrl: URL;
  /** Who a question goes to; null where the project holds no key. */
  provider: AskSettings["provider"] | null;
};

export function createAskLimits({
  pool,
  authorizer,
  audit,
  baseUrl,
  provider,
}: Dependencies) {
  const resource = { kind: "admin" as const, id: "ask_in_search" };
  const record = (
    principal: Principal,
    requestId: string,
    action: string,
    decision: "allow" | "deny",
    reason?: string,
  ) =>
    audit
      .record({
        principal,
        requestId,
        action,
        resource,
        decision,
        status: decision === "allow" ? "ok" : "forbidden",
        ...(reason === undefined ? {} : { reason }),
      })
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });

  /** A person's own browser session, or mb's own token; nothing else. */
  function ownSignIn(principal: Principal) {
    const connection = principal.connection;
    if (principal.kind !== "person" || principal.impersonation) return null;
    if (connection?.kind === "session" && principal.via === "browser")
      return { id: connection.id, channel: "web" };
    // A token is mb's own, on a sign-in that is still there; a connector's or
    // a declared app's is not.
    if (
      connection?.kind === "oauth" &&
      connection.sessionId !== null &&
      viaMbCli(principal)
    )
      return { id: connection.sessionId, channel: "cli" };
    return null;
  }

  /**
   * An admin viewing as someone else is refused, with nothing recorded here:
   * the view-as guard refuses and audits these routes before a request gets
   * this far, and the audit of a view takes no action of theirs.
   */
  function refuseView(principal: Principal) {
    if (principal.impersonation) throw forbidden();
  }

  async function permit(
    principal: Principal,
    requestId: string,
    action: "get_ask_limits" | "set_ask_limits",
  ) {
    refuseView(principal);
    const write = action === "set_ask_limits";
    const session = ownSignIn(principal);
    try {
      if (session === null || !principal.roles.includes("admin"))
        throw forbidden();
      requireOAuthGrant(principal, forbidden, {
        write,
        baseUrl,
        area: "Ask AI limit",
        scope: LIMITS_WRITE_SCOPE,
      });
      if (
        principal.connection?.kind === "oauth" &&
        !write &&
        !principal.scopes?.includes("metrics:read")
      )
        throw forbidden();
      const [allowed] = await authorizer.authorize(
        principal,
        write ? "manage_access" : "read_access",
        [{ ...resource, id: "access", attr: {} }],
      );
      if (!allowed) throw forbidden();
    } catch (error) {
      await record(
        principal,
        requestId,
        action,
        "deny",
        error instanceof ServiceError ? error.code : "authorizer_unavailable",
      );
      throw error instanceof ServiceError ? error : unavailable(error);
    }
    return session;
  }

  async function read(db: Pool | PoolClient) {
    const {
      rows: [now],
    } = await db.query<{
      day_spent: string;
      month_spent: string;
      day_search: string;
      month_search: string;
      day_resets: Date;
      month_resets: Date;
      month_start: Date;
    }>(READ);
    if (now === undefined) throw new Error("No ask_in_search spend read");
    const lines = new Map(
      (
        await db.query<{ scope: string; micro_usd: string | null }>(DEFAULTS)
      ).rows.map((row) => [row.scope, amount(row.micro_usd)]),
    );
    const people = await db.query<{
      email: string;
      own_limit: boolean;
      micro_usd: string | null;
      spent: string;
      questions: number;
      marked_right: number;
    }>(PEOPLE, [now.month_start]);
    const everyone = lines.get("person_month") ?? null;
    const project = (
      scope: "project_day" | "project_month",
      spent: string,
      search: string,
      resets: Date,
    ) => {
      const most = lines.get(scope) ?? null;
      return {
        limit_micro_usd: most,
        spent_micro_usd: Number(spent),
        resets_at: resets.toISOString(),
        search_spent_micro_usd: Number(search),
        // As ask_in_search_search_open() divides it.
        search_limit_micro_usd: most === null ? null : Math.floor(most / 5),
      };
    };
    return askLimitsShape.parse({
      project: {
        day: project(
          "project_day",
          now.day_spent,
          now.day_search,
          now.day_resets,
        ),
        month: project(
          "project_month",
          now.month_spent,
          now.month_search,
          now.month_resets,
        ),
      },
      person_month: { limit_micro_usd: everyone },
      people: people.rows.map((row) => ({
        email: row.email,
        own_limit: row.own_limit,
        limit_micro_usd: row.own_limit ? amount(row.micro_usd) : everyone,
        spent_micro_usd: Number(row.spent),
        questions: row.questions,
        marked_right: row.marked_right,
      })),
    });
  }

  /** The changes as the database applies them, with people by their id. */
  async function changesOf(body: unknown): Promise<Change[]> {
    const parsed = askLimitChangeInput.safeParse(body);
    if (!parsed.success)
      throw invalid(
        parsed.error.issues[0]?.path.join(".") || "body",
        "A limit is whole micro-dollars or null, and nothing else may be sent.",
        '{"project_month_micro_usd": 25000000}',
      );
    const {
      people = [],
      project_day_micro_usd: day,
      project_month_micro_usd: month,
      person_month_micro_usd: each,
    } = parsed.data;
    const changes: Change[] = [];
    for (const [scope, value] of [
      ["project_day", day],
      ["project_month", month],
      ["person_month", each],
    ] as const)
      if (value !== undefined)
        changes.push({ scope, person_id: null, micro_usd: value });
    for (const [at, person] of people.entries()) {
      const { rows } = await pool.query<{ id: string }>(
        'select id from public."user" where lower(email) = lower($1)',
        [person.email],
      );
      if (rows.length === 0)
        throw new ServiceError(
          400,
          "ask_in_search.person_unknown",
          "Nobody who has signed in has this email.",
          undefined,
          {
            field: `people.${String(at)}.email`,
            rule: "A person's own limit is set once they have signed in.",
            suggestion: "Use an email from mb ask limits show, or from Access.",
          },
        );
      for (const { id } of rows)
        changes.push(
          "default" in person
            ? { scope: "person_month", person_id: id, remove: true }
            : {
                scope: "person_month",
                person_id: id,
                micro_usd: person.month_micro_usd,
              },
        );
    }
    if (changes.length === 0)
      throw invalid(
        "body",
        "Name at least one limit to change.",
        '{"project_month_micro_usd": 25000000}',
      );
    return changes;
  }

  return {
    /** A person's own month: what they spent, their limit and when it starts again. */
    async ownUse(principal: Principal, requestId: string) {
      refuseView(principal);
      try {
        if (ownSignIn(principal) === null) throw forbidden();
        requireOAuthGrant(principal, forbidden, {
          write: false,
          baseUrl,
          scope: LIMITS_WRITE_SCOPE,
        });
      } catch (error) {
        await record(principal, requestId, "get_ask_use", "deny", "forbidden");
        throw error;
      }
      try {
        const {
          rows: [used],
        } = await pool.query<{
          spent: string;
          questions: number;
          resets: Date;
        }>(OWN, [principal.id]);
        const {
          rows: [own],
        } = await pool.query<{ micro_usd: string | null }>(OWN_LIMIT, [
          principal.id,
        ]);
        if (used === undefined || own === undefined)
          throw new Error("No ask_in_search use read");
        const asks = await allowedToAsk(authorizer, principal);
        await record(principal, requestId, "get_ask_use", "allow");
        return askOwnUseShape.parse({
          limit_micro_usd: amount(own.micro_usd),
          spent_micro_usd: Number(used.spent),
          questions: used.questions,
          resets_at: used.resets.toISOString(),
          provider: asks ? provider : null,
        });
      } catch (error) {
        throw error instanceof ServiceError ? error : unavailable(error);
      }
    },

    async get(principal: Principal, requestId: string) {
      await permit(principal, requestId, "get_ask_limits");
      const found = await read(pool).catch((cause: unknown) => {
        throw unavailable(cause);
      });
      await record(principal, requestId, "get_ask_limits", "allow");
      return found;
    },

    async set(principal: Principal, requestId: string, body: unknown) {
      const session = await permit(principal, requestId, "set_ask_limits");
      const changes = await changesOf(body).catch((cause: unknown) => {
        throw cause instanceof ServiceError ? cause : unavailable(cause);
      });
      const client = await pool.connect().catch((cause: unknown) => {
        throw unavailable(cause);
      });
      let discard = false;
      try {
        await client.query("begin");
        await client.query(
          "select public.ask_in_search_limit_apply($1,$2,$3,$4,$5,$6)",
          [
            principal.id,
            session.id,
            session.channel,
            principal.client_id,
            requestId,
            JSON.stringify(changes),
          ],
        );
        const saved = await read(client);
        await client.query("commit");
        return saved;
      } catch (error) {
        try {
          await client.query("rollback");
        } catch (cause) {
          discard = true;
          throw unavailable(cause);
        }
        const refusal = databaseRefusal(error);
        if (refusal === null) throw unavailable(error);
        await record(
          principal,
          requestId,
          "set_ask_limits",
          "deny",
          refusal.code,
        );
        throw refusal;
      } finally {
        client.release(discard);
      }
    },
  };
}

export type AskLimits = ReturnType<typeof createAskLimits>;
