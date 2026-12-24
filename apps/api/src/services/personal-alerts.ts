import { maskedAlertFields } from "./alert-field-access.js";
import {
  hiddenFromAssistant,
  isAssistant,
  refuseWithheldFromAssistant,
  type AssistantAlertDeps,
} from "./assistant-alerts.js";
import type pg from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import {
  alertCondition,
  alertMaxMessages,
  personalAlertConditionError,
} from "../access/page-catalog.js";
import {
  mayCarryEmail,
  nameFor,
  session,
  type Principal,
} from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { PERSONAL_ALERTS_WRITE_SCOPE } from "../auth/requested-scope.js";
import { authorizedAlertSource } from "./alert-source.js";
import { alertField, alertFilters } from "./alert-fields.js";
import { checkAlertFields } from "./alert-field-access.js";
import {
  CHECK_FAILED,
  CHECK_RETRIES,
  CHECKING,
  LAST_CHECKED,
  lastCheckShape,
  RUN_CHECKS,
} from "./alert-last-check.js";
import {
  isAlertId,
  projectAlertRefusal,
  resetAlert,
  resetRefusal,
} from "./alert-reset.js";
import type { EvaluatedAlertRule } from "./alert-rule.js";
import type { CatalogService } from "./catalog.js";
import {
  personalAlertId as personalAlertName,
  personalAlertRows,
} from "./personal-alert-rows.js";
import { unavailable, type DatasetCatalog } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { notFound, ServiceError } from "./service-error.js";

const condition = z
  .union(
    [
      alertCondition.options[0],
      alertCondition.options[1],
      alertCondition.options[2],
    ],
    { error: personalAlertConditionError },
  )
  .refine(
    (when) => !("change" in when) || when.change.length <= 64,
    "Use a signed percentage of at most 64 characters.",
  );
export const recipientQuery = z.strictObject({
  cursor: z.string().min(1).max(200).optional(),
});
/** One person's whole address, to find who it belongs to. */
export const recipientAddress = z.strictObject({
  email: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .refine(
      (value) => value.isWellFormed() && !/\p{Cc}/u.test(value),
      "Use an address with no control characters.",
    ),
});
/**
 * What one look-up of an address takes from the caller's query allowance: six a
 * minute at the default 60 queries, so nobody tests a list of guessed addresses.
 */
export const RECIPIENT_LOOKUP_COST = 10;
export const recipientPage = z.object({
  /**
   * The address for a person who may read access (an admin), in their own
   * browser session and `mb`. For anyone else the name, or null.
   */
  people: z.array(
    z.object({
      id: z.string(),
      email: z.string().optional(),
      name: z.string().nullable().optional(),
    }),
  ),
  roles: z.array(z.string()),
  next_cursor: z.string().nullable(),
});
const channel = z.enum(["inbox", "email", "slack"]);
const channels = z
  .array(channel)
  .max(3)
  .refine(
    (values) => new Set(values).size === values.length,
    "Choose each channel once.",
  );
const label = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (value) => value.isWellFormed() && !/\p{Cc}/u.test(value),
    "Use a label with no control characters.",
  );
const metric = z
  .string()
  .max(200)
  .regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u);
const grain = z.enum(["day", "week", "month"]);
const severity = z.enum(["info", "warning", "critical"]);
export const personalAlertInput = z.strictObject({
  label,
  metric,
  when: condition,
  grain,
  severity: severity.default("warning"),
  channels: channels.nullable().optional(),
  /** Each entry keeps the rows whose field is one of its values. */
  filters: alertFilters.optional(),
  /** One dimension: the rule is checked for each of its values. */
  by: alertField.nullable().optional(),
  /** At most so many emails and Slack messages a day, week or month; null means no limit. */
  max_messages: alertMaxMessages.nullable().optional(),
});
export const personalAlertId = z.strictObject({ id: z.uuid() });
export const personalAlertShape = z.object({
  id: z.uuid(),
  name: z.string(),
  label,
  metric,
  when: condition,
  grain,
  severity,
  enabled: z.boolean(),
  channels: channels.nullable(),
  filters: alertFilters,
  by: alertField.nullable(),
  max_messages: alertMaxMessages.nullable(),
});
export const personalAlertsShape = z.object({
  alerts: z.array(personalAlertShape.extend(lastCheckShape)),
});
/** The one change that keeps the alert as it is: what it sent and checked stays. */
export const personalAlertLimitInput = z.strictObject({
  /** Null removes the limit. */
  max_messages: alertMaxMessages.nullable(),
});
export const personalAlertLimitShape = personalAlertShape.pick({
  id: true,
  max_messages: true,
});
export const removedPersonalAlertShape = z.object({ removed: z.literal(true) });

type Input = z.infer<typeof personalAlertInput>;
type PersonalAlert = z.infer<typeof personalAlertShape>;

/**
 * The surface a person manages their own alerts from: their own sign-in, in
 * the browser, the Metrics Book CLI or MCP; any other OAuth client is
 * refused. A change over MCP needs the alerts:write scope. A draft alert's
 * preview is admitted the same way as making one (alert-preview.ts).
 */
export function requireOwnAlertAccount(principal: Principal, changes: boolean) {
  if (
    principal.kind !== "person" ||
    principal.impersonation ||
    principal.page_export
  )
    throw new ServiceError(
      403,
      "forbidden",
      "Use your own sign-in to manage personal alerts.",
    );
  const browser = principal.via === "browser";
  const cli =
    ["api", "cli"].includes(principal.via) && principal.client_id === "mb-cli";
  const mcp = principal.via === "mcp";
  if (!browser && !cli && !mcp)
    throw new ServiceError(
      403,
      "forbidden",
      "Use the browser, Metrics Book CLI or MCP.",
    );
  if (
    changes &&
    !browser &&
    !cli &&
    !principal.scopes?.includes(PERSONAL_ALERTS_WRITE_SCOPE)
  )
    throw new ServiceError(
      403,
      "forbidden",
      "Authorize the alerts:write scope to change personal alerts.",
    );
}

/** A person's name for a caller who gets no addresses. A sign-in without a name of its own has its address as one. */
function toldName(principal: Principal, name: string | null): string | null {
  const told = nameFor(principal, name);
  return told?.includes("@") === true ? null : told;
}

export function createPersonalAlerts(deps: {
  pool: pg.Pool;
  audit: AuditLog;
  catalog: Pick<CatalogService, "getMetric">;
  gitSha: string;
  datasets: DatasetCatalog;
  authorizer: Authorizer;
  /** Counts each look-up of an address (RECIPIENT_LOOKUP_COST). */
  limiter: Pick<RateLimiter, "reserve">;
  available: readonly string[];
  /** The project's first day of the week, which a weekly alert's period follows. */
  weekStarts: string;
  /** Says whether an assistant may see a metric's value. */
  queries?: AssistantAlertDeps["queries"];
}) {
  const {
    pool,
    audit,
    catalog,
    gitSha,
    datasets,
    authorizer,
    limiter,
    available,
    weekStarts,
  } = deps;
  type Action =
    | "list"
    | "create"
    | "update"
    | "remove"
    | "reset"
    | "list_alert_recipients"
    | "find_alert_recipient";
  const READS: readonly Action[] = [
    "list",
    "list_alert_recipients",
    "find_alert_recipient",
  ];
  async function record(
    principal: Principal,
    requestId: string,
    action: Action,
    id: string,
    error?: ServiceError,
    reason?: string,
  ) {
    try {
      await audit.record({
        principal,
        requestId,
        action,
        resource: { kind: "personal_alert", id },
        decision: error ? "deny" : "allow",
        status: error?.code ?? "ok",
        ...(reason !== undefined && { reason }),
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  }
  function requireOwnAccount(principal: Principal, action: Action) {
    requireOwnAlertAccount(principal, !READS.includes(action));
  }
  async function decide<T>(
    principal: Principal,
    requestId: string,
    action: Action,
    id: string,
    work: (allow: (resourceId?: string) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    try {
      requireOwnAccount(principal, action);
      return await work((resourceId = id) =>
        record(principal, requestId, action, resourceId),
      );
    } catch (cause) {
      if (cause instanceof ServiceError && cause.code === "unavailable")
        throw cause;
      const error = cause instanceof ServiceError ? cause : unavailable(cause);
      await record(principal, requestId, action, id, error);
      throw error;
    }
  }
  async function transaction<T>(
    work: (client: pg.PoolClient) => Promise<T>,
    dryRun = false,
  ) {
    const client = await pool.connect().catch((cause: unknown) => {
      throw unavailable(cause);
    });
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query(dryRun ? "rollback" : "commit");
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
      if (cause instanceof ServiceError) throw cause;
      const refused = resetRefusal(cause);
      if (refused) throw refused;
      if (
        typeof cause === "object" &&
        cause !== null &&
        "constraint" in cause &&
        cause.constraint === "personal_alert_rule_limit"
      )
        throw new ServiceError(
          409,
          "invalid_limit",
          "Remove a personal alert before adding another. You can have up to 32.",
        );
      if (
        typeof cause === "object" &&
        cause !== null &&
        "constraint" in cause &&
        cause.constraint === "personal_alert_rule_condition"
      )
        throw new ServiceError(
          400,
          "invalid_body",
          "The database refused this alert condition.",
          undefined,
          {
            field: "when",
            rule: "personal alert condition",
            suggestion:
              "Use change with against, above with at_most, or below with at_least, with numbers of at most 100 digits.",
          },
        );
      if (
        typeof cause === "object" &&
        cause !== null &&
        "constraint" in cause &&
        (cause.constraint === "personal_alert_rule_filters" ||
          cause.constraint === "personal_alert_rule_breakdown")
      )
        throw new ServiceError(
          400,
          "invalid_body",
          "The database refused this alert's filters or breakdown.",
          undefined,
          {
            field:
              cause.constraint === "personal_alert_rule_filters"
                ? "filters"
                : "by",
            rule: "at most 5 filters of 1 to 20 values each, and one model.field breakdown",
            suggestion:
              "Send filters as [{field, values}] with fewer or shorter values, and by as one model.field.",
          },
        );
      if (
        typeof cause === "object" &&
        cause !== null &&
        "constraint" in cause &&
        cause.constraint === "personal_alert_rule_max_messages"
      )
        throw new ServiceError(
          400,
          "invalid_body",
          "The database refused this alert's limit on messages.",
          undefined,
          {
            field: "max_messages",
            rule: "count from 1 to 100, per day, week or month",
            suggestion:
              'Send max_messages as {"count": 3, "per": "week"}, or null for no limit.',
          },
        );
      throw unavailable(cause);
    }
  }
  return {
    // Refuse a caller who may not write before reading what they sent.
    // A refusal names what was asked for when it is a short, plain name.
    admit(
      principal: Principal,
      requestId: string,
      action: "create" | "remove",
      input: unknown,
    ) {
      const asked =
        typeof input === "object" && input !== null
          ? (input as Record<string, unknown>)[
              action === "create" ? "metric" : "id"
            ]
          : undefined;
      const id =
        typeof asked === "string" && /^[\w.:-]{1,200}$/u.test(asked)
          ? asked
          : "unvalidated";
      return decide(principal, requestId, action, id, () => Promise.resolve());
    },
    async recipients(principal: Principal, requestId: string, cursor?: string) {
      return decide(
        principal,
        requestId,
        "list_alert_recipients",
        principal.id,
        async (allow) => {
          const result = await pool.query<{
            id: string;
            email: string;
            name: string | null;
          }>(
            `select id,email,name from "user" where not coalesce(banned,false)
           and ($1::text is null or id>$1)
           and jsonb_array_length(access_person(id)->'roles')>0 order by id limit 201`,
            [cursor ?? null],
          );
          const listed = result.rows.slice(0, 200);
          // Choosing a recipient takes a name. The address goes only to who
          // reads it in the list of people too, over a channel that carries one.
          const addresses =
            mayCarryEmail(principal) &&
            (
              await authorizer.authorize(principal, "read_access", [
                { kind: "admin", id: "access", attr: {} },
              ])
            )[0] === true;
          const people = listed.map(({ id, email, name }) => {
            if (addresses) return { id, email };
            return { id, name: toldName(principal, name) };
          });
          await allow();
          return {
            people,
            roles: principal.roles,
            next_cursor:
              result.rows.length > 200 ? (listed.at(-1)?.id ?? null) : null,
          };
        },
      );
    },
    /**
     * Who an address belongs to, for a caller who already has all of it: a
     * person who signs in with a password has their address as their name, so
     * the list tells a colleague nothing to pick them by. One page of the same
     * shape as the list's, holding one person or nobody. Nobody is the answer
     * for a suspended person too. The audit row names who was found, never the
     * address asked for.
     */
    async findRecipient(
      principal: Principal,
      requestId: string,
      { email }: z.infer<typeof recipientAddress>,
    ) {
      return decide(
        principal,
        requestId,
        "find_alert_recipient",
        principal.id,
        async (allow) => {
          if (limiter.reserve === undefined)
            throw new Error("this limiter cannot reserve");
          const taken = await limiter.reserve(
            principal,
            "query",
            RECIPIENT_LOOKUP_COST,
          );
          if (!taken.allowed)
            throw new ServiceError(
              429,
              "rate_limited",
              `Rate limited. Retry after ${String(taken.retryAfter)} s.`,
              taken.retryAfter,
            );
          const { rows } = await pool.query<{
            id: string;
            name: string | null;
          }>(
            `select id,name from "user" where access_fold(email)=access_fold($1)
             and not coalesce(banned,false)
             and jsonb_array_length(access_person(id)->'roles')>0`,
            [email],
          );
          // Sign-in stores an address once. Two people under one is nobody.
          const found = rows.length === 1 ? rows : [];
          await allow(found[0]?.id ?? "nobody");
          return {
            people: found.map(({ id, name }) => ({
              id,
              name: toldName(principal, name),
            })),
            roles: principal.roles,
            next_cursor: null,
          };
        },
      );
    },
    async list(principal: Principal, requestId: string) {
      return decide(
        principal,
        requestId,
        "list",
        principal.id,
        async (allow) => {
          const [rules, settings, checks] = await Promise.all([
            personalAlertRows(pool, { owner: principal.id }),
            pool.query<{
              rule_channels: Record<string, z.infer<typeof channel>[]>;
            }>(
              "select rule_channels from notification_setting where user_id=$1",
              [principal.id],
            ),
            pool.query<{
              id: string;
              at: Date | null;
              checking: boolean;
              failed: boolean;
              retries: boolean;
            }>(
              `with k as materialized (${RUN_CHECKS})
               select r.id,${LAST_CHECKED} as at,${CHECKING} as checking,${CHECK_FAILED} as failed,${CHECK_RETRIES} as retries
               from personal_alert_rule r left join alert_check o on o.personal_rule_id=r.id
               left join k on k.dataset=split_part(r.metric,'.',1) where r.user_id=$1`,
              [principal.id],
            ),
          ]);
          const hidden = await hiddenFromAssistant(
            { pool, authorizer, datasets, queries: deps.queries },
            principal,
            rules.map(
              ({ rule }) => `${rule.metric.dataset}.${rule.metric.metric}`,
            ),
          );
          // A filter's field that is withheld tells the same as the value would.
          const masked = isAssistant(authorizer, principal)
            ? await maskedAlertFields(
                { pool, authorizer },
                principal,
                rules.flatMap(({ rule }) =>
                  (rule.filters ?? []).map(({ field }) => field),
                ),
              )
            : new Set<string>();
          const checked = new Map(checks.rows.map((row) => [row.id, row]));
          const overrides = settings.rows[0]?.rule_channels ?? {};
          const alerts = rules
            .filter(
              ({ rule }) =>
                !hidden.has(`${rule.metric.dataset}.${rule.metric.metric}`) &&
                !(rule.filters ?? []).some((f) => masked.has(f.field)),
            )
            .sort(
              (a, b) =>
                b.created_at.getTime() - a.created_at.getTime() ||
                a.id.localeCompare(b.id),
            )
            .map(({ id, label, enabled, rule }) => ({
              ...personalAlertShape.parse({
                id,
                name: rule.name,
                label,
                enabled,
                metric: `${rule.metric.dataset}.${rule.metric.metric}`,
                when: rule.when,
                grain: rule.grain,
                severity: rule.severity,
                filters: rule.filters ?? [],
                by: rule.by?.[0] ?? null,
                max_messages: rule.max_messages ?? null,
                channels: Object.hasOwn(overrides, rule.name)
                  ? (overrides[rule.name] ?? []).filter((value) =>
                      available.includes(value),
                    )
                  : null,
              }),
              last_checked_at: checked.get(id)?.at?.toISOString() ?? null,
              checking: checked.get(id)?.checking ?? false,
              check_failed: checked.get(id)?.failed ?? false,
              check_retries: checked.get(id)?.retries ?? false,
            }));
          await allow();
          return { alerts };
        },
      );
    },
    async create(
      principal: Principal,
      requestId: string,
      input: Input,
    ): Promise<PersonalAlert> {
      const [dataset, measure] = input.metric.split(".") as [string, string];
      return decide(
        principal,
        requestId,
        "create",
        input.metric,
        async (allow) => {
          if (input.channels?.some((value) => !available.includes(value)))
            throw new ServiceError(
              400,
              "invalid_body",
              "Choose channels enabled by this project.",
              undefined,
              { field: "channels" },
            );
          const filters = input.filters ?? [];
          const by = input.by ?? null;
          const maxMessages = input.max_messages ?? null;
          const rule: EvaluatedAlertRule = {
            name: "personal_alert_draft",
            metric: { dataset, metric: measure },
            when: input.when,
            grain: input.grain,
            severity: input.severity,
            notify: ["owner"],
          };
          if (
            !(await authorizedAlertSource(
              pool,
              datasets,
              gitSha,
              rule,
              authorizer,
              principal,
            ))
          )
            throw notFound("metric_not_found");
          const definition = await catalog.getMetric(principal, {
            name: input.metric,
          });
          if (!definition.values?.date)
            throw new ServiceError(
              409,
              "values_unavailable",
              "This metric needs a calendar date before it can be monitored.",
            );
          // Every filter and breakdown field needs query rights, unmasked.
          await checkAlertFields(
            { pool, authorizer },
            principal,
            definition,
            filters,
            by,
          );
          // Whether it fires says what its value is.
          await refuseWithheldFromAssistant(
            { pool, authorizer, datasets, queries: deps.queries },
            principal,
            input.metric,
          );
          return transaction(async (client) => {
            const inserted = await client.query<{ id: string }>(
              "insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,filters,breakdown,max_messages) values($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8,$9::jsonb) returning id",
              [
                principal.id,
                input.label,
                input.metric,
                JSON.stringify(input.when),
                input.grain,
                input.severity,
                JSON.stringify(filters),
                by,
                maxMessages && JSON.stringify(maxMessages),
              ],
            );
            const id = inserted.rows[0]?.id;
            if (id === undefined) throw unavailable();
            const name = personalAlertName(id);
            if (input.channels != null)
              await client.query(
                `insert into notification_setting(user_id,rule_channels)
             values($1,jsonb_build_object($2::text,$3::jsonb))
             on conflict(user_id) do update set rule_channels =
             notification_setting.rule_channels || excluded.rule_channels`,
                [principal.id, name, JSON.stringify(input.channels)],
              );
            const created = personalAlertShape.parse({
              ...input,
              id,
              name,
              enabled: true,
              channels: input.channels ?? null,
              filters,
              by,
              max_messages: maxMessages,
            });
            await allow(id);
            return created;
          });
        },
      );
    },
    /**
     * Changes nothing but the limit. The database moves the messages that still
     * wait to the new one, and no check starts. Their own alert only: another
     * person's is not found.
     */
    async setLimit(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
      { max_messages }: z.infer<typeof personalAlertLimitInput>,
    ): Promise<z.infer<typeof personalAlertLimitShape>> {
      // The database writes the allow decision with the change.
      return decide(principal, requestId, "update", id, () =>
        transaction(async (client) => {
          const { rows } = await client
            .query<{ changed: boolean }>(
              "select alert_personal_limit($1,$2,$3,$4,$5,$6,$7::jsonb,$8) as changed",
              [
                principal.id,
                session(principal),
                principal.via,
                principal.client_id,
                requestId,
                id,
                max_messages && JSON.stringify(max_messages),
                weekStarts,
              ],
            )
            .catch((cause: unknown) => {
              if (
                z
                  .object({ constraint: z.literal("alert_limit_person") })
                  .safeParse(cause).success
              )
                throw new ServiceError(
                  403,
                  "forbidden",
                  "Use your own live sign-in to change an alert's limit.",
                );
              throw cause;
            });
          if (rows[0]?.changed !== true) throw notFound("not_found");
          return { id, max_messages };
        }),
      );
    },
    async remove(
      principal: Principal,
      requestId: string,
      { id }: { id: string },
    ) {
      return decide(principal, requestId, "remove", id, (allow) =>
        transaction(async (client) => {
          const deleted = await client.query(
            "delete from personal_alert_rule where user_id=$1 and id=$2",
            [principal.id, id],
          );
          if (deleted.rowCount !== 1) throw notFound("not_found");
          await client.query(
            "update notification_setting set rule_channels=rule_channels-$2::text where user_id=$1 and rule_channels ? $2::text",
            [principal.id, personalAlertName(id)],
          );
          await allow();
          return { removed: true as const };
        }),
      );
    },
    /**
     * Starts the caller's own alert over. The database writes the allow decision
     * with it. A dry run asks the database the same and takes it back, so its
     * decision is written here.
     */
    async reset(
      principal: Principal,
      requestId: string,
      id: string,
      dryRun = false,
    ) {
      return decide(principal, requestId, "reset", id, async () => {
        if (!isAlertId(id)) throw projectAlertRefusal();
        const result = await transaction(async (client) => {
          const stored = await client.query<{
            revision: string;
            grain: z.infer<typeof grain>;
            metric: string;
          }>(
            "select revision,grain,metric from personal_alert_rule where user_id=$1 and id=$2",
            [principal.id, id],
          );
          if (!stored.rows[0]) throw notFound("not_found");
          await refuseWithheldFromAssistant(
            { pool, authorizer, datasets, queries: deps.queries },
            principal,
            stored.rows[0].metric,
          );
          return resetAlert(client, principal, requestId, weekStarts, {
            id,
            team: null,
            ...stored.rows[0],
          });
        }, dryRun);
        if (dryRun)
          await record(principal, requestId, "reset", id, undefined, "dry_run");
        return { applied: !dryRun, reset: !dryRun, ...result };
      });
    },
  };
}
