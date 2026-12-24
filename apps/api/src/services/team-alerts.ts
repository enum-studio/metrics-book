import {
  hiddenFromAssistant,
  isAssistant,
  refuseWithheldFromAssistant,
} from "./assistant-alerts.js";
import type pg from "pg";
import { z } from "zod";
import { nameFor, session, type Principal } from "../access/principal.js";
import { needsConsent } from "../auth/client-ids.js";
import { grantShape } from "../access/database-access.js";
import {
  alertCondition,
  alertMaxMessages,
  teamSuggestion,
} from "../access/page-catalog.js";
import type { createPersonalAlerts } from "./personal-alerts.js";
import {
  alertWithholding,
  type WithheldCandidate,
} from "./team-alert-visibility.js";
import { alertRule } from "./alert-rule.js";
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
import { authorizedAlertSource } from "./alert-source.js";
import { notFound, ServiceError, unavailable } from "./query.js";

const person = z.object({ id: z.string(), name: z.string().nullable() });
const fields = {
  label: z.string(),
  metric: z.string(),
  when: alertCondition,
  grain: z.enum(["day", "week", "month"]),
  severity: z.enum(["info", "warning", "critical"]),
  /** Each entry keeps the rows whose field is one of its values. */
  filters: alertFilters.optional(),
  /** One dimension: the rule is checked for each of its values; null removes it. */
  by: alertField.nullable().optional(),
  /** At most so many emails and Slack messages a day, week or month; null removes the limit. */
  max_messages: alertMaxMessages.nullable().optional(),
};
export const teamAlertInput = z.strictObject(fields);
type TeamAlertInput = z.infer<typeof teamAlertInput>;
export const teamAlertPatch = teamAlertInput
  .omit({ metric: true })
  .partial()
  .extend({ revision: z.uuid(), enabled: z.boolean().optional() })
  .strict();
const snapshot = teamAlertInput.omit({ when: true }).extend({
  label: z.string().nullable(),
  metric: z.string().nullable(),
  condition: alertCondition.nullable(),
  enabled: z.boolean(),
  // A change from before filters existed has neither key.
  filters: alertFilters.nullable().default([]),
  by: alertField.nullable().default(null),
  // A change from before messages could be limited has no such key.
  max_messages: alertMaxMessages.nullable().default(null),
});
export const teamAlertHistory = z.object({
  withheld: z.boolean().default(false),
  actor: person,
  action: z.enum(["create", "update", "pause", "resume", "delete"]),
  at: z
    .string()
    .transform((value) => new Date(value).toISOString())
    .pipe(z.iso.datetime()),
  before: snapshot.nullable(),
  after: snapshot.nullable(),
});
export const teamAlertShape = teamAlertInput.extend({
  withheld: z.boolean().default(false),
  label: z.string().nullable(),
  metric: z.string().nullable(),
  when: alertCondition.nullable(),
  /** Null when the alert is withheld. */
  filters: alertFilters.nullable(),
  by: alertField.nullable(),
  max_messages: alertMaxMessages.nullable(),
  id: z.uuid(),
  name: z.string(),
  team: z.string(),
  enabled: z.boolean(),
  revision: z.uuid(),
  muted: z.boolean(),
  can_edit: z.boolean(),
  created_by: person,
  latest_change: teamAlertHistory.nullable(),
  last_fired_at: z
    .string()
    .transform((value) => new Date(value).toISOString())
    .pipe(z.iso.datetime())
    .nullable(),
  recipient_count: z.number(),
  last_checked_at: z
    .string()
    .transform((value) => new Date(value).toISOString())
    .pipe(z.iso.datetime())
    .nullable(),
  checking: lastCheckShape.checking,
  /** Both null when the alert is withheld. */
  check_failed: lastCheckShape.check_failed.nullable(),
  check_retries: lastCheckShape.check_retries.nullable(),
});
export const teamShape = z.object({
  role: z.string(),
  member_count: z.number(),
  editors: z.array(person),
  can_edit: z.boolean(),
  declared: z
    .boolean()
    .describe(
      "False for a role that shell.yml does not declare as a team. It is listed while it has alerts, and gets no new ones.",
    ),
});
export const teamAlertsShape = z.object({
  teams: z.array(teamShape),
  team_alerts: z.array(teamAlertShape),
});
export const teamAlertResult = z.object({
  applied: z.boolean(),
  alert: teamAlertShape,
});
export const teamAlertDelete = z.object({
  applied: z.boolean(),
  removed: z.boolean(),
  id: z.uuid(),
});
export const teamAlertMute = z.strictObject({ muted: z.boolean() });
export const teamAlertMuteResult = teamAlertMute.extend({
  applied: z.boolean(),
  id: z.uuid(),
});
export const teamAlertName = (id: string) => `team_${id.replaceAll("-", "")}`;

const EDITORS =
  "select id,name from team_alert_people(array[$1]) where editor order by name,id";
const LIST = `with members as materialized (select * from team_alert_people($2::text[])),
  teams as (select role,count(*)::int as member_count,
    coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id) filter(where editor),'[]'::jsonb) as editors,
    bool_or(id=$1 and editor) as can_edit from members group by role),
  k as materialized (${RUN_CHECKS}),
  alerts as (select r.role,r.created_at,r.id,jsonb_build_object('id',r.id,'name','team_'||replace(r.id::text,'-',''),'team',r.role,
    'label',r.label,'metric',r.metric,'when',r.condition,'filters',r.filters,'by',r.breakdown,'max_messages',r.max_messages,'grain',r.grain,'severity',r.severity,'enabled',r.enabled,'revision',r.revision,
    'muted',exists(select from team_alert_mute m where m.rule_id=r.id and m.user_id=$1),'can_edit',caller.editor,
    'created_by',jsonb_build_object('id',r.created_by,'name',(select name from "user" where id=r.created_by)),
    'latest_change',(select jsonb_build_object('actor',jsonb_build_object('id',h.actor,'name',u.name),'action',h.action,'at',h.at,'before',h.before,'after',h.after)
      from team_alert_change h left join "user" u on u.id=h.actor where h.rule_id=r.id order by h.id desc limit 1),
    'last_fired_at',(select max(created_at) from notification where team_rule_id=r.id and recipient_user_id=$1),
    'recipient_count',(select count(*) from members m where m.role=r.role and not exists(select from team_alert_mute muted where muted.rule_id=r.id and muted.user_id=m.id)),
    'last_checked_at',${LAST_CHECKED},'checking',${CHECKING},'check_failed',${CHECK_FAILED},'check_retries',${CHECK_RETRIES}) as alert
    from team_alert_rule r join members caller on caller.role=r.role and caller.id=$1
      left join alert_check o on o.team_rule_id=r.id left join k on k.dataset=split_part(r.metric,'.',1) where ($3::uuid is null or r.id=$3))
  select jsonb_build_object('role',t.role,'member_count',t.member_count,'editors',t.editors,'can_edit',t.can_edit) as team,
    coalesce((select jsonb_agg(a.alert order by a.created_at,a.id) from alerts a where a.role=t.role),'[]'::jsonb) as alerts from teams t order by t.role`;

type Deps = Omit<
  Parameters<typeof createPersonalAlerts>[0],
  "available" | "limiter"
> & {
  /** The teams the project declares, in its order (declaredTeams). */
  teams: readonly string[];
};
/**
 * The session team_alert_apply checks is live: the browser's or the CLI's.
 * A connector the person allowed writes on its grant instead, named by its
 * client, so it outlives the browser session that approved it
 * (connector_grant_live); it sends none.
 */
function writeSession(principal: Principal): string | null {
  const connection = principal.connection;
  return connection?.kind === "oauth" && needsConsent(connection.id)
    ? null
    : session(principal);
}

/** A person as this caller is told them: the name only where nameFor gives it. */
const told = <T extends { name: string | null }>(
  principal: Principal,
  someone: T,
): T => ({ ...someone, name: nameFor(principal, someone.name) });

export function createTeamAlerts(deps: Deps) {
  function editorRefusal(
    principal: Principal,
    team: string,
    editors: { name: string }[],
  ) {
    const names = editors.flatMap((e) => nameFor(principal, e.name) ?? []);
    return new ServiceError(
      403,
      "alerts.not_team_editor",
      "Only this team's alert editors can change its alerts.",
      undefined,
      {
        rule: "current team membership and an alert editor appointment",
        field: "team",
        value: team,
        team,
        suggestion: names.length
          ? `Ask ${names.join(" or ")}, the ${team} team's alert editors.`
          : editors.length
            ? `Ask one of the ${team} team's alert editors.`
            : `Ask an admin to appoint alert editors for ${team}.`,
      },
    );
  }
  async function audit(
    principal: Principal,
    requestId: string,
    action: string,
    id: string,
    error?: ServiceError,
  ) {
    try {
      await deps.audit.record({
        principal,
        requestId,
        action: principal.impersonation
          ? "browser_operation"
          : "team_alert_decision",
        resource: { kind: "team_alert", id },
        decision: error ? "deny" : "allow",
        status: error?.code ?? "ok",
        // The attempted action, so a refused delete reads differently from a
        // refused update.
        reason: action,
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  }
  async function currentPerson(principal: Principal, action: string) {
    const connection = principal.connection;
    if (
      principal.kind !== "person" ||
      principal.impersonation ||
      principal.page_export ||
      !connection ||
      !["session", "oauth"].includes(connection.kind) ||
      !(
        principal.via === "browser" ||
        (["api", "cli"].includes(principal.via) &&
          principal.client_id === "mb-cli") ||
        principal.via === "mcp"
      ) ||
      (action !== "view" &&
        principal.via === "mcp" &&
        !principal.scopes?.includes("alerts:write"))
    )
      throw new ServiceError(
        403,
        "forbidden",
        "Use your own browser, mb-cli or MCP sign-in with alerts:write for MCP changes.",
      );
    const liveRow = await deps.pool.query<{ grant: unknown }>(
      `select access_person(id) as grant from "user" where id=$1 and not banned`,
      [principal.id],
    );
    if (!liveRow.rows[0]) throw notFound("not_found");
    return { ...principal, ...grantShape.parse(liveRow.rows[0].grant) };
  }
  async function decide<T>(
    principal: Principal,
    requestId: string,
    action: string,
    team: string | null,
    id: string | null,
    work: (live: Principal, team: string) => Promise<T>,
    patch?: unknown,
    // The database function wrote the allow decision in the change's own
    // transaction, so a failed audit rolled the change back.
    decidedInTransaction = false,
  ): Promise<T> {
    try {
      const live = await currentPerson(principal, action);
      if (id) {
        const row = await deps.pool.query<{ role: string }>(
          "select role from team_alert_rule where id=$1 and ($2::text is null or role=$2) union select role from team_alert_change where rule_id=$1 and ($2::text is null or role=$2) and $3::boolean limit 1",
          [id, team, action === "view"],
        );
        if (!row.rows[0]) throw notFound("not_found");
        team = row.rows[0].role;
      }
      if (team === null || !live.roles.includes(team))
        throw notFound("not_found");
      const editors = await deps.pool.query<{ id: string; name: string }>(
        EDITORS,
        [team],
      );
      if (action === "update") {
        const parsed = teamAlertPatch.safeParse(patch);
        if (parsed.success) {
          const changes = {
            ...parsed.data,
            ...(parsed.data.when ? { condition: parsed.data.when } : {}),
          };
          const derived = await deps.pool.query<{ action: string }>(
            "select team_alert_action(team_alert_snapshot(r),team_alert_snapshot(r)||($2::jsonb-'revision'-'when')) as action from team_alert_rule r where id=$1",
            [id, JSON.stringify(changes)],
          );
          action =
            derived.rows[0]?.action === "none"
              ? "update"
              : (derived.rows[0]?.action ?? "update");
        }
      }
      // A reset needs what an edit needs. The audit says which of the two it was.
      const permission = action === "reset" ? "update" : action;
      const [allowed] = await deps.authorizer.authorize(live, permission, [
        {
          kind: "team_alert",
          id: id ?? team,
          attr: { team, editors: editors.rows.map((e) => e.id) },
        },
      ]);
      if (!allowed) {
        if (action === "view" || action === "mute") throw notFound("not_found");
        throw editorRefusal(live, team, editors.rows);
      }
      const result = await work(live, team);
      if (!decidedInTransaction)
        await audit(live, requestId, action, id ?? team);
      return result;
    } catch (cause) {
      const error = cause instanceof ServiceError ? cause : unavailable(cause);
      if (error.code !== "unavailable")
        await audit(
          principal,
          requestId,
          action,
          id ?? team ?? "unavailable",
          error,
        );
      throw error;
    }
  }
  async function transaction<T>(
    dryRun: boolean,
    work: (client: pg.PoolClient) => Promise<T>,
    /** Set where a lost editor appointment is answered with who can write. */
    editorWrite?: { principal: Principal; team: string },
  ) {
    const client = await deps.pool.connect();
    let discard = false;
    async function rollback() {
      try {
        await client.query("rollback");
      } catch (rollbackError) {
        discard = true;
        throw unavailable(rollbackError);
      }
    }
    try {
      let result: T;
      try {
        await client.query("begin");
        result = await work(client);
        await client.query("set constraints all immediate");
        if (!dryRun) await client.query("commit");
      } catch (cause) {
        await rollback();
        if (cause instanceof ServiceError) throw cause;
        const refused = resetRefusal(cause);
        if (refused) throw refused;
        const error = z
          .object({
            code: z.string(),
            constraint: z.string().optional(),
            detail: z.string().optional(),
          })
          .safeParse(cause).data;
        if (
          error?.constraint === "team_alert_member_required" ||
          error?.code === "P0002"
        )
          throw notFound("not_found");
        if (error?.constraint === "team_alert_editor_required" && editorWrite) {
          const { principal, team } = editorWrite;
          const editors = await deps.pool.query<{ name: string }>(EDITORS, [
            team,
          ]);
          throw editorRefusal(principal, team, editors.rows);
        }
        if (error?.constraint === "team_alert_no_change")
          throw new ServiceError(
            400,
            "alerts.no_change",
            "Nothing changed.",
            undefined,
            {
              field: "body",
              value: "unchanged",
              rule: "At least one field must change",
              suggestion: "Send at least one changed field.",
            },
          );
        if (error?.constraint === "team_alert_rule_revision")
          throw new ServiceError(
            409,
            "alerts.stale_revision",
            "The alert changed. Read it again and use its current revision.",
            undefined,
            {
              field: "revision",
              value: error.detail,
              rule: "The expected revision must match the current revision",
              suggestion: "Read the alert and send its current revision.",
            },
          );
        if (error?.constraint === "team_alert_rule_limit")
          throw new ServiceError(
            409,
            "alerts.team_limit",
            "Remove a team alert before adding another. Each team can have 32.",
            undefined,
            {
              field: "team",
              value: Number(error.detail ?? 32),
              rule: "At most 32 alerts per team",
              suggestion: "Delete a team alert before creating another.",
            },
          );
        if (error?.code === "42501")
          throw new ServiceError(
            403,
            "forbidden",
            "Your live sign-in and team editor membership are required.",
          );
        if (error && ["23514", "23502", "22P02", "22023"].includes(error.code))
          throw new ServiceError(
            400,
            "invalid_body",
            "The database refused this alert.",
            undefined,
            {
              field: error.constraint,
              rule: "team alert constraints",
              suggestion:
                "Use a label of 1-120 characters, a valid metric, condition, grain and severity, at most 5 filters of 1 to 20 values, one model.field breakdown, and max_messages with a count from 1 to 100 per day, week or month.",
            },
          );
        throw unavailable(cause);
      }
      if (dryRun) await rollback();
      return result;
    } finally {
      client.release(discard);
    }
  }
  type Snapshot = z.infer<typeof snapshot>;
  function redactHistory(
    change: z.infer<typeof teamAlertHistory>,
    isWithheld: (rule: Snapshot) => boolean,
  ) {
    // Each snapshot is withheld on its own terms (alertWithholding), so an
    // edit that dropped a masked filter redacts only the snapshot holding it.
    const hide = (value: Snapshot | null) => value && isWithheld(value);
    const withheld = Boolean(hide(change.before) || hide(change.after));
    const redact = (value: Snapshot | null) =>
      value && hide(value)
        ? {
            ...value,
            label: null,
            metric: null,
            condition: null,
            filters: null,
            by: null,
          }
        : value;
    return {
      ...change,
      withheld,
      before: redact(change.before),
      after: redact(change.after),
    };
  }
  async function present(principal: Principal, values: unknown[]) {
    const alerts = values.map((value) => teamAlertShape.parse(value));
    const snapshots = alerts.flatMap((alert) =>
      [alert.latest_change?.before, alert.latest_change?.after].filter(
        (value): value is Snapshot => Boolean(value),
      ),
    );
    const hidden = await withholding(principal, [...alerts, ...snapshots]);
    // Left out whole for an assistant, not blanked.
    const listed = isAssistant(deps.authorizer, principal)
      ? alerts.filter((alert) => !hidden(alert))
      : alerts;
    return listed.map((alert) => {
      const withheld = hidden(alert);
      return {
        ...alert,
        withheld,
        created_by: told(principal, alert.created_by),
        ...(withheld
          ? {
              label: null,
              metric: null,
              when: null,
              filters: null,
              by: null,
              // The time of a data refresh can tell which dataset it is, and
              // so can a failed check that a refresh of it made good.
              last_checked_at: null,
              check_failed: null,
              check_retries: null,
            }
          : {}),
        latest_change: alert.latest_change
          ? redactHistory(
              {
                ...alert.latest_change,
                actor: told(principal, alert.latest_change.actor),
              },
              hidden,
            )
          : null,
      };
    });
  }
  /** What is withheld from this reader, and from their assistant a metric's value too. */
  async function withholding(principal: Principal, rules: WithheldCandidate[]) {
    const withheld = await alertWithholding(deps, principal, rules);
    const hidden = await hiddenFromAssistant(
      deps,
      principal,
      rules.map(({ metric }) => metric),
    );
    return (rule: WithheldCandidate) =>
      withheld(rule) || (rule.metric !== null && hidden.has(rule.metric));
  }
  async function readOne(
    client: Pick<pg.Pool, "query">,
    principal: Principal,
    id: string,
  ) {
    const rows = await client.query<{ alerts: unknown[] }>(LIST, [
      principal.id,
      principal.roles,
      id,
    ]);
    const [alert] = await present(
      principal,
      rows.rows.flatMap((row) => row.alerts),
    );
    if (!alert) throw notFound("not_found");
    return alert;
  }
  /** The metric of a rule, for an editor who may read it; hidden otherwise. */
  async function watched(live: Principal, team: string, body: TeamAlertInput) {
    const rule = alertRule(
      { ...body, condition: body.when, breakdown: body.by ?? null },
      "team_alert_draft",
      [team],
    );
    if (
      !(await authorizedAlertSource(
        deps.pool,
        deps.datasets,
        deps.gitSha,
        rule,
        deps.authorizer,
        live,
      ))
    )
      throw notFound("metric_not_found");
    return deps.catalog.getMetric(live, { name: body.metric });
  }
  return {
    async list(principal: Principal, requestId: string) {
      try {
        const live = await currentPerson(principal, "view");
        const rows = await deps.pool.query<{
          team: unknown;
          alerts: unknown[];
        }>(LIST, [live.id, live.roles, null]);
        const candidates = rows.rows
          .map((row) => {
            const team = teamShape.omit({ declared: true }).parse(row.team);
            const declared = deps.teams.includes(team.role);
            return { ...row, team: { ...team, declared } };
          })
          // An access role is no team. One that has alerts from before stays.
          .filter(({ team, alerts }) => team.declared || alerts.length > 0);
        const allowed = await deps.authorizer.authorize(
          live,
          "view",
          candidates.map(({ team }) => ({
            kind: "team_alert",
            id: team.role,
            attr: { team: team.role, editors: team.editors.map((e) => e.id) },
          })),
        );
        const visible = candidates.filter((_, index) => allowed[index]);
        const result = {
          teams: visible.map(({ team }) => ({
            ...team,
            editors: team.editors.map((editor) => told(live, editor)),
          })),
          team_alerts: await present(
            live,
            visible.flatMap((row) => row.alerts),
          ),
        };
        await audit(live, requestId, "view", "teams");
        return result;
      } catch (cause) {
        const error =
          cause instanceof ServiceError ? cause : unavailable(cause);
        if (error.code !== "unavailable")
          await audit(principal, requestId, "view", "teams", error);
        throw error;
      }
    },
    history(principal: Principal, requestId: string, role: string, id: string) {
      return decide(principal, requestId, "view", role, id, async (live) => {
        const rows = await deps.pool.query<{ change: unknown }>(
          `select jsonb_build_object('actor',jsonb_build_object('id',h.actor,'name',u.name),'action',h.action,'at',h.at,'before',h.before,'after',h.after) as change from team_alert_change h left join "user" u on u.id=h.actor where h.rule_id=$1 order by h.id desc limit 100`,
          [id],
        );
        const history = rows.rows.map((r) => teamAlertHistory.parse(r.change));
        const hidden = await withholding(
          live,
          history.flatMap((h) =>
            [h.before, h.after].filter((value): value is Snapshot =>
              Boolean(value),
            ),
          ),
        );
        const redacted = history.map((h) =>
          redactHistory({ ...h, actor: told(live, h.actor) }, hidden),
        );
        return {
          history: isAssistant(deps.authorizer, live)
            ? redacted.filter(({ withheld }) => !withheld)
            : redacted,
        };
      });
    },
    change(
      principal: Principal,
      requestId: string,
      role: string,
      id: string | null,
      input: unknown,
      operation: "create" | "update" | "delete",
      dryRun = false,
    ) {
      return decide(
        principal,
        requestId,
        operation,
        role,
        id,
        async (live, team) => {
          const parsed = (
            operation === "create"
              ? teamAlertInput
              : operation === "update"
                ? teamAlertPatch
                : z.strictObject({ revision: z.uuid() })
          ).safeParse(input);
          if (!parsed.success)
            throw new ServiceError(
              400,
              "invalid_body",
              "Send the documented team alert fields and current revision.",
            );
          if (operation === "create" && !deps.teams.includes(team))
            throw new ServiceError(
              400,
              "alert_editors.unknown_team",
              "Only a team the project declares gets new alerts.",
              undefined,
              {
                field: "team",
                value: team,
                rule: "a team named in teams: of a shell.yml group",
                // An editor is no admin: name only the teams they are in.
                suggestion: teamSuggestion(
                  deps.teams.filter((each) => live.roles.includes(each)),
                  "Ask an admin which teams can have alerts.",
                ),
              },
            );
          if (operation !== "delete") {
            const prior = id
              ? (
                  await deps.pool.query<TeamAlertInput>(
                    'select label,metric,condition as "when",grain,severity,filters,breakdown as "by",max_messages from team_alert_rule where id=$1',
                    [id],
                  )
                ).rows[0]
              : undefined;
            const onlyEnabled = Object.keys(parsed.data).every(
              (key) => key === "revision" || key === "enabled",
            );
            // Validate inherited values only after proving the editor may read them.
            if (prior && !onlyEnabled) {
              const withheld = await alertWithholding(deps, live, [prior]);
              if (withheld(prior)) throw notFound("metric_not_found");
            }
            const body = teamAlertInput
              .strip()
              .parse({ ...prior, ...parsed.data });
            const definition = await watched(live, team, body);
            if (!definition.values?.date) {
              if (operation === "create")
                throw new ServiceError(
                  409,
                  "values_unavailable",
                  "This metric needs a calendar date before it can be monitored.",
                );
              throw notFound("metric_not_found");
            }
            // Every filter and breakdown field, stored or sent, needs this
            // editor's query rights, unmasked, on every edit but a pause or
            // resume alone: that changes no field, and a field masked for this
            // editor since must not keep them from stopping the rule.
            if (operation === "create" || !onlyEnabled)
              await checkAlertFields(
                deps,
                live,
                definition,
                body.filters ?? [],
                body.by,
              );
            // Whether it fires says what its value is.
            if (operation === "create" || !onlyEnabled)
              await refuseWithheldFromAssistant(deps, live, body.metric);
          }
          return transaction(
            dryRun,
            async (client) => {
              const kind = operation;
              const result = await client.query<{ result: { id: string } }>(
                "select team_alert_apply($1,$2,$3,$4,$5,$6) as result",
                [
                  live.id,
                  writeSession(live),
                  live.via,
                  live.client_id,
                  requestId,
                  JSON.stringify({ ...parsed.data, kind, role: team, id }),
                ],
              );
              const target = z
                .object({ id: z.uuid() })
                .parse(result.rows[0]?.result).id;
              if (operation === "delete")
                return { applied: !dryRun, removed: !dryRun, id: target };
              return {
                applied: !dryRun,
                alert: await readOne(client, live, target),
              };
            },
            { principal: live, team },
          );
        },
        input,
        !dryRun,
      );
    },
    /**
     * Starts a team's alert over for everyone. The editor must be able to read
     * the metric and every field of the alert in the clear, as for an edit: what
     * the new check sends must not answer a question they may not ask.
     */
    reset(
      principal: Principal,
      requestId: string,
      role: string,
      id: string,
      dryRun = false,
    ) {
      const target = isAlertId(id) ? id : null;
      return decide(
        principal,
        requestId,
        "reset",
        role,
        target,
        async (live, team) => {
          if (target === null) throw projectAlertRefusal();
          const { rows } = await deps.pool.query<
            TeamAlertInput & { revision: string }
          >(
            'select label,metric,condition as "when",grain,severity,filters,breakdown as "by",max_messages,revision from team_alert_rule where id=$1',
            [target],
          );
          const rule = rows[0];
          if (!rule) throw notFound("not_found");
          const withheld = await alertWithholding(deps, live, [rule]);
          if (withheld(rule)) throw notFound("metric_not_found");
          const definition = await watched(live, team, rule);
          if (!definition.values?.date) throw notFound("metric_not_found");
          await checkAlertFields(
            deps,
            live,
            definition,
            rule.filters ?? [],
            rule.by,
          );
          await refuseWithheldFromAssistant(deps, live, rule.metric);
          return transaction(
            dryRun,
            async (client) => ({
              applied: !dryRun,
              reset: !dryRun,
              ...(await resetAlert(client, live, requestId, deps.weekStarts, {
                id: target,
                team,
                revision: rule.revision,
                grain: rule.grain,
              })),
            }),
            { principal: live, team },
          );
        },
        undefined,
        !dryRun,
      );
    },
    mute(
      principal: Principal,
      requestId: string,
      id: string,
      muted: boolean,
      dryRun = false,
    ) {
      return decide(
        principal,
        requestId,
        "mute",
        null,
        id,
        (live) =>
          transaction(dryRun, async (client) => {
            await client.query(
              "select team_alert_mute_apply($1,$2,$3,$4,$5,$6,$7)",
              [
                live.id,
                writeSession(live),
                live.via,
                live.client_id,
                requestId,
                id,
                muted,
              ],
            );
            return { applied: !dryRun, id, muted };
          }),
        undefined,
        !dryRun,
      );
    },
  };
}
export type TeamAlerts = ReturnType<typeof createTeamAlerts>;
