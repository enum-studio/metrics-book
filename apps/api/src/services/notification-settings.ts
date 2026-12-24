import {
  fieldsTaken,
  hiddenFromAssistant,
  type AssistantAlertDeps,
} from "./assistant-alerts.js";
import type { CatalogService } from "./catalog.js";
import { channelState, channelStates } from "./channel-states.js";
import { teamWithholding } from "./team-alert-visibility.js";
import { grantShape } from "../access/database-access.js";
import { storedAlertFields } from "./alert-rule.js";
import type pg from "pg";
import { z } from "zod";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { Authorizer } from "../access/authorize.js";
import {
  alertCondition,
  alertMaxMessages,
  type CatalogAlertRule,
  type ProjectApp,
} from "../access/page-catalog.js";
import { readAccessFile } from "../access/project-access.js";
import { type Principal, viaMbCli } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { authorizedAlertSource } from "./alert-source.js";
import { worksHeld, workRule } from "./app-work.js";
import { decideApps } from "./apps.js";
import { personalAlertRows } from "./personal-alert-rows.js";
import { ServiceError, unavailable, type DatasetCatalog } from "./query.js";

const channelList = z.array(z.string());
const schedule = z.strictObject({
  timezone: z.string(),
  quiet_start: z.string().nullable(),
  quiet_end: z.string().nullable(),
  digest: z.string(),
  digest_hour: z.number().int(),
});
const ruleChannelOverrides = z.record(z.string().min(1), channelList);
export const notificationSettingsInput = schedule.extend({
  channels: channelList.optional(),
  rule_channels: z.record(z.string().min(1), channelList.nullable()).optional(),
});
const storedSettings = schedule.extend({
  channels: channelList,
  rule_channels: ruleChannelOverrides,
});
export const notificationSettingsShape = storedSettings.extend({
  available_channels: channelList,
  rules: z.array(
    z.object({
      name: z.string(),
      metric: z.string().nullable(),
      severity: z.enum(["info", "warning", "critical"]),
      grain: z.enum(["day", "week", "month"]).optional(),
      when: alertCondition.nullable().optional(),
      max_messages: alertMaxMessages.nullable().optional(),
      source: z.enum(["personal", "team"]).optional(),
      team: z.string().optional(),
      withheld: z.boolean().optional(),
      label: z.string().nullable().optional(),
      file: z.string().optional(),
      /** Each Slack channel a project alert names, with what became of its newest message. */
      slack_channels: z.array(channelState).optional(),
    }),
  ),
  /** Question events, each chosen like a rule under its own name. */
  questions: z.array(
    z.object({
      name: z.enum([
        "question:asked",
        "question:answered",
        "question:verified",
      ]),
      label: z.string(),
    }),
  ),
  /**
   * The kinds of work in the apps the person may open, each chosen like a rule
   * under its own name. Only email and Slack are sent: the work itself is
   * listed for them whatever they choose. Always answered; optional so that a
   * client can read an answer of an older version.
   */
  work: z
    .array(
      z.object({
        name: z.string(),
        app: z.string(),
        app_label: z.string(),
        label: z.string(),
      }),
    )
    .optional(),
});
/**
 * The question events a person can route (docs/decisions/saved_usage_questions.md).
 * Without a choice of their own, each follows the default channels, as a rule does.
 */
export const QUESTION_EVENTS = [
  { name: "question:asked", label: "A question is sent to you" },
  {
    name: "question:answered",
    label: "A question you asked or own is answered",
  },
  { name: "question:verified", label: "Your question or answer is verified" },
] as const;
type SettingsRule = z.infer<typeof notificationSettingsShape>["rules"][number];
type SettingsWork = NonNullable<
  z.infer<typeof notificationSettingsShape>["work"]
>[number];
type Listed = { rules: SettingsRule[]; work: SettingsWork[] };
type NotificationSettings = z.infer<typeof notificationSettingsInput>;
type StoredSettings = z.infer<typeof storedSettings>;
const DEFAULT: StoredSettings = {
  channels: ["inbox"],
  rule_channels: {},
  timezone: "UTC",
  quiet_start: null,
  quiet_end: null,
  digest: "off",
  digest_hour: 8,
};
const SETTING_COLUMNS =
  "channels,rule_channels,timezone,quiet_start,quiet_end,digest,digest_hour";
const configValidator = new Ajv2020().compile<{
  notifications?: { email?: boolean; slack?: boolean };
}>({
  type: "object",
  properties: {
    notifications: {
      type: "object",
      properties: { email: { type: "boolean" }, slack: { type: "boolean" } },
    },
  },
});
export function notificationChannels(root: string): string[] {
  const config = readAccessFile(
    root,
    "stack.yml",
    configValidator,
  ).notifications;
  return [
    "inbox",
    ...(config?.email ? ["email"] : []),
    ...(config?.slack ? ["slack"] : []),
  ];
}
export function createNotificationSettings(
  pool: pg.Pool,
  audit: AuditLog,
  available: readonly string[],
  visibility: {
    rules: readonly CatalogAlertRule[];
    gitSha: string;
    catalog: Pick<CatalogService, "getMetric">;
    datasets: DatasetCatalog;
    authorizer: Authorizer;
    /** The project's apps, whose work a person routes too. */
    apps?: readonly ProjectApp[];
    /** Says whether an assistant may see a metric's value. */
    queries?: AssistantAlertDeps["queries"];
  },
) {
  async function access(
    principal: Principal,
    requestId: string,
    write: boolean,
  ) {
    const allowed =
      principal.kind === "person" &&
      !principal.impersonation &&
      (principal.via === "browser" || viaMbCli(principal));
    await audit.record({
      principal,
      requestId,
      action: write ? "set_notification_settings" : "get_notification_settings",
      resource: { kind: "person", id: principal.id },
      decision: allowed ? "allow" : "deny",
      status: allowed ? "ok" : "forbidden",
    });
    if (!allowed)
      throw new ServiceError(
        403,
        "forbidden",
        "Use your own browser or command-line sign-in.",
      );
  }
  async function visibleRules(principal: Principal): Promise<SettingsRule[]> {
    const { rules, gitSha, datasets, authorizer } = visibility;
    const visible: SettingsRule[] = [];
    const project: { rule: CatalogAlertRule; messages: boolean }[] = [];
    try {
      const personal = await personalAlertRows(pool, { owner: principal.id });
      const candidates = [
        ...rules.map((rule) => ({ rule, label: undefined })),
        ...personal,
      ];
      for (const { rule, label } of candidates) {
        const source = await authorizedAlertSource(
          pool,
          datasets,
          gitSha,
          rule,
          authorizer,
          principal,
        );
        if (source) {
          if (label === undefined)
            project.push({ rule, messages: !source.rowScoped });
          visible.push({
            name: rule.name,
            metric: `${rule.metric.dataset}.${rule.metric.metric}`,
            severity: rule.severity,
            grain: rule.grain,
            when: rule.when,
            max_messages: rule.max_messages ?? null,
            ...(label === undefined
              ? { file: `alerts/${rule.name}.yml` }
              : { source: "personal", label }),
          });
        }
      }
      const states = await channelStates(
        pool,
        project,
        available.includes("slack"),
      );
      for (const entry of visible) {
        const channels =
          entry.source === undefined ? states.get(entry.name) : undefined;
        if (channels) entry.slack_channels = channels;
      }
      const grant = await pool.query<{ grant: unknown }>(
        "select access_person($1) as grant",
        [principal.id],
      );
      const live = { ...principal, ...grantShape.parse(grant.rows[0]?.grant) };
      const result = await pool.query(
        // One call for all the caller's roles: each call computes access_person for
        // every active user, so a call per rule would repeat that work.
        "with people as materialized (select * from team_alert_people($1::text[])) select r.*,array(select p.id from people p where p.role=r.role and p.editor) as editors from team_alert_rule r where r.role=any($1::text[]) order by r.role,r.id",
        [live.roles],
      );
      const teamRules = storedAlertFields
        .extend({
          id: z.uuid(),
          role: z.string(),
          label: z.string(),
          editors: z.array(z.string()),
        })
        .array()
        .parse(result.rows);
      const teams = [
        ...new Map(teamRules.map((rule) => [rule.role, rule])).values(),
      ];
      const permissions = await authorizer.authorize(
        live,
        "view",
        teams.map((rule) => ({
          kind: "team_alert",
          id: rule.role,
          attr: { team: rule.role, editors: rule.editors },
        })),
      );
      const allowed = new Set(
        teams.filter((_, index) => permissions[index]).map((rule) => rule.role),
      );
      // The team list's rule: a rule withheld there is withheld here.
      const readable = teamRules.filter((rule) => allowed.has(rule.role));
      const candidateOf = (rule: (typeof readable)[number]) => ({
        metric: rule.metric,
        filters: rule.filters,
        by: rule.breakdown,
      });
      const { withheld: hidden, left } = await teamWithholding(
        { pool, ...visibility },
        live,
        readable.map(candidateOf),
      );
      for (const rule of readable) {
        if (left(candidateOf(rule))) continue;
        const withheld = hidden(candidateOf(rule));
        visible.push({
          name: `team_${rule.id.replaceAll("-", "")}`,
          source: "team",
          team: rule.role,
          label: withheld ? null : rule.label,
          metric: withheld ? null : rule.metric,
          when: withheld ? null : rule.condition,
          max_messages: rule.max_messages,
          grain: rule.grain,
          severity: rule.severity,
          withheld,
        });
      }
      // A project's or the person's own alert the ceiling takes is left out too.
      const kept = await hiddenFromAssistant(
        { pool, ...visibility },
        principal,
        visible.map((rule) => (rule.source === "team" ? null : rule.metric)),
      );
      const narrowed = candidates.map(({ rule }) => ({
        name: rule.name,
        fields:
          "filters" in rule
            ? (rule.filters ?? []).map(({ field }) => field)
            : [],
      }));
      const masked = await fieldsTaken(
        { pool, authorizer },
        principal,
        narrowed.flatMap(({ fields }) => fields),
      );
      const filtered = new Set(
        narrowed.flatMap(({ name, fields }) =>
          fields.some((field) => masked.has(field)) ? [name] : [],
        ),
      );
      return visible.filter(
        ({ name, source, metric }) =>
          source === "team" ||
          (!(metric !== null && kept.has(metric)) && !filtered.has(name)),
      );
    } catch (cause) {
      throw unavailable(cause);
    }
  }
  const listed = async (principal: Principal): Promise<Listed> => {
    const [rules, opened] = await Promise.all([
      visibleRules(principal),
      decideApps(visibility.authorizer, principal, visibility.apps ?? []),
    ]);
    return {
      rules,
      work: opened.flatMap((each) =>
        worksHeld(each).map(([work, { label }]) => ({
          name: workRule(each.app.name, work),
          app: each.app.name,
          app_label: each.app.label,
          label,
        })),
      ),
    };
  };
  const namesOf = ({ rules, work }: Listed) =>
    new Set<string>(
      [...rules, ...QUESTION_EVENTS, ...work].map(({ name }) => name),
    );
  function present(settings: StoredSettings, shown: Listed) {
    const names = namesOf(shown);
    const enabled = (channels: string[]) =>
      channels.filter((channel) => available.includes(channel));
    return {
      ...settings,
      channels: enabled(settings.channels),
      rule_channels: Object.fromEntries(
        Object.entries(settings.rule_channels)
          .filter(([name]) => names.has(name))
          .map(([name, channels]) => [name, enabled(channels)]),
      ),
      available_channels: [...available],
      rules: shown.rules,
      questions: QUESTION_EVENTS.map((event) => ({ ...event })),
      work: shown.work,
    };
  }
  // Omission preserves the saved choice. A deliberate empty list silences
  // the scope. Other edits retain choices for temporarily disabled channels.
  function updateChannels(previous: string[], next?: string[]) {
    if (next === undefined) return previous;
    return next.length === 0
      ? []
      : [
          ...next,
          ...previous.filter((channel) => !available.includes(channel)),
        ];
  }
  function validateChannels(channels: string[], field: string) {
    if (channels.some((channel) => !available.includes(channel)))
      throw new ServiceError(
        400,
        "invalid_body",
        "Choose channels enabled by this project.",
        undefined,
        {
          field,
          value: channels.join(","),
          rule: available.join(", "),
          suggestion:
            "Choose any channels enabled by this project or pass an empty list.",
        },
      );
  }
  async function save(principal: Principal, input: NotificationSettings) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(
        "insert into notification_setting (user_id) values ($1) on conflict (user_id) do nothing",
        [principal.id],
      );
      const { rows } = await client.query<StoredSettings>(
        `select ${SETTING_COLUMNS} from notification_setting where user_id=$1 for update`,
        [principal.id],
      );
      const current = rows[0];
      if (!current) throw new Error("Missing notification settings");
      const overrides = new Map(Object.entries(current.rule_channels));
      for (const [name, channels] of Object.entries(
        input.rule_channels ?? {},
      )) {
        if (channels === null) overrides.delete(name);
        else
          overrides.set(
            name,
            updateChannels(overrides.get(name) ?? [], channels),
          );
      }
      const saved = await client.query<StoredSettings>(
        `update notification_setting set channels=$2,timezone=$3,quiet_start=$4,quiet_end=$5,
          digest=$6,digest_hour=$7,rule_channels=$8 where user_id=$1 returning ${SETTING_COLUMNS}`,
        [
          principal.id,
          updateChannels(current.channels, input.channels),
          input.timezone,
          input.quiet_start,
          input.quiet_end,
          input.digest,
          input.digest_hour,
          JSON.stringify(Object.fromEntries(overrides)),
        ],
      );
      const result = saved.rows[0];
      if (!result) throw new Error("Missing saved notification settings");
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
      throw cause;
    }
  }
  return {
    async get(principal: Principal, requestId: string) {
      await access(principal, requestId, false);
      const shown = await listed(principal);
      const { rows } = await pool.query<StoredSettings>(
        `select ${SETTING_COLUMNS} from notification_setting where user_id=$1`,
        [principal.id],
      );
      return present(rows[0] ?? DEFAULT, shown);
    },
    async set(
      principal: Principal,
      requestId: string,
      input: NotificationSettings,
    ) {
      await access(principal, requestId, true);
      const shown = await listed(principal);
      const names = namesOf(shown);
      if (input.channels !== undefined)
        validateChannels(input.channels, "channels");
      for (const [name, channels] of Object.entries(
        input.rule_channels ?? {},
      )) {
        if (!names.has(name))
          throw new ServiceError(
            400,
            "invalid_body",
            "Choose a rule listed in your notification settings.",
            undefined,
            {
              field: "rule_channels",
              value: "unlisted rule",
              rule: "Rule listed in your notification settings",
              suggestion:
                "Read your notification settings and choose one of the listed rules.",
            },
          );
        if (channels !== null) validateChannels(channels, "rule_channels");
      }
      try {
        return present(await save(principal, input), shown);
      } catch (cause) {
        if (
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          ["23514", "23502", "22023"].includes(String(cause.code))
        )
          throw new ServiceError(
            400,
            "invalid_body",
            "Use valid channels, a time zone, two different HH:MM quiet times, and digest off or daily with an hour from 0 to 23.",
            undefined,
            {
              field: "notification_settings",
              value: "invalid settings",
              rule: "notification_setting constraints",
              suggestion:
                "Use enabled channels, timezone UTC, quiet_start and quiet_end null, digest off, digest_hour 8.",
            },
          );
        throw unavailable(cause);
      }
    },
  };
}
