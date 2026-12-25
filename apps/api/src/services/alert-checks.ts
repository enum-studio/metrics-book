import {
  fieldsTaken,
  hiddenFromAssistant,
  isAssistant,
  tagsTaken,
  type AssistantAlertDeps,
} from "./assistant-alerts.js";
import { maskedAlertFields } from "./alert-field-access.js";
import { teamAlertRows } from "./team-alert-rows.js";
import type pg from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { databaseRolesForUser } from "../access/database-access.js";
import {
  type CatalogAction,
  type AlertMaxMessages,
  type CatalogAlertRule,
} from "../access/page-catalog.js";
import { channelOf } from "../access/channel-reader.js";
import { mayCarryEmail, type Principal } from "../access/principal.js";
import { decideTags } from "../access/policy-tags.js";
import type { AuditLog } from "../audit/audit-log.js";
import { WEEK_STARTS } from "../brand/load.js";
import type { Logger } from "../log.js";
import { appOfClient } from "../auth/client-ids.js";
import { jsonBytes, type AlertMessageState } from "./alert-message-render.js";
import {
  TooManyGroups,
  type AlertWindow,
  type createAlertService,
} from "./alerts.js";
import { rankGroups, type AlertGroup } from "./alerts-arithmetic.js";
import { auditedRead } from "./audited-read.js";
import { personalAlertRows } from "./personal-alert-rows.js";
import type { MetricOwners } from "./metric-owners.js";
import { ownName } from "./pauses.js";
import { RUN_STATUS } from "./models-state.js";
import {
  notFound,
  ServiceError,
  unavailable,
  type DatasetCatalog,
} from "./query.js";
import type { RecordStore } from "./record-store.js";
import { readForChannel, type ChannelRefusal } from "./alert-channel-read.js";
import {
  CHANNEL_FAILURES,
  channelFailure,
  limitReached,
  PERSON_FAILURES,
} from "./channel-failures.js";
import { CURRENT_CATALOG, metricResources } from "./alert-source.js";
import { alertLink, linkTarget, resolveStored } from "./links.js";
import type { Ui } from "./ui.js";
import { authorizeInChunks, mayRunEach } from "./visibility.js";

/**
 * The policy tags of these notifications that are masked for the reader now,
 * decided in one batched Cerbos `policy_tag` decision. Cerbos failing never
 * unmasks: the read fails.
 */
export async function maskedNow(
  authorizer: Authorizer,
  principal: Principal,
  items: readonly { unmasked_tags: readonly string[] }[],
): Promise<ReadonlySet<string>> {
  const tags = [...new Set(items.flatMap((item) => item.unmasked_tags))];
  if (tags.length === 0) return new Set();
  try {
    return (await decideTags(authorizer, principal, tags)).masked;
  } catch (cause) {
    throw unavailable(cause);
  }
}

/** What the database keeps of one evaluation at most: values, and bytes of text. */
const STATE_VALUES = 500;
const STATE_BYTES = 262_144;

/** The state with the first ranked values that fit; its count stays whole. */
function withOver(
  state: Omit<AlertMessageState, "over" | "over_count">,
  ranked: readonly AlertGroup[],
): AlertMessageState {
  const bounded: AlertMessageState = {
    ...state,
    over_count: ranked.length,
    over: [],
  };
  let room = STATE_BYTES - jsonBytes(bounded);
  for (const { by, value, change } of ranked.slice(0, STATE_VALUES)) {
    // A missing value never triggers.
    if (value === null) continue;
    const entry = {
      // jsonb holds no NUL, and one in a name must not cost the person the
      // whole message.
      group: Object.fromEntries(
        Object.entries(by).map(([field, member]) => [
          field,
          typeof member === "string" ? member.replaceAll("\0", "") : member,
        ]),
      ),
      value,
      change: change === null ? null : String(change),
    };
    room -= jsonBytes(entry) + 2;
    if (room < 0) break;
    bounded.over.push(entry);
  }
  return bounded;
}

/** The database keeps 64 characters of format; a longer one shows the plain number. */
function shortFormat(format: string | null): string | null {
  return format !== null && format.length <= 64 ? format : null;
}

function withoutTags<T extends { unmasked_tags: string[] }>(
  notice: T,
): Omit<T, "unmasked_tags"> {
  const item: Partial<T> = { ...notice };
  delete item.unmasked_tags;
  return item as Omit<T, "unmasked_tags">;
}

export const notificationShape = z.object({
  kind: z.literal("alert"),
  id: z.uuid(),
  rule: z.string(),
  label: z.string().optional(),
  team: z.string().nullable(),
  severity: z.enum(["critical", "warning", "info"]),
  metric: z.string(),
  period: z.string(),
  group: z.record(z.string(), z.union([z.string(), z.boolean(), z.null()])),
  value: z.string().nullable(),
  change: z.string().nullable(),
  withheld: z.boolean(),
  /** Our screen, the project's template while it is off, or null (links.ts). */
  link: z.string().nullable(),
  link_target: linkTarget,
  follow_up: z.string().nullable(),
  follow_up_type: z.string().nullable(),
  /** The action that explains the follow-up, with the limits of its text. */
  follow_up_action: z
    .object({
      name: z.string(),
      label: z.string(),
      min: z.number().optional(),
      max: z.number().optional(),
    })
    .optional(),
  created_at: z.string(),
  read_at: z.string().nullable(),
});
/**
 * An event on a question the reader may see: its title and the resource's
 * label, never the question's or an answer's body. A question the reader can
 * no longer see is withheld, with no title or label.
 */
export const questionNotificationShape = z.object({
  kind: z.literal("question"),
  id: z.uuid(),
  event: z.enum(["asked", "answered", "verified"]),
  question_id: z.uuid(),
  title: z.string().nullable(),
  resource_label: z.string().nullable(),
  withheld: z.boolean(),
  link: z.string().nullable(),
  link_target: linkTarget,
  created_at: z.string(),
  read_at: z.string().nullable(),
});
/**
 * Told to an admin: a project alert did not reach the Slack channel it names.
 * It names the alert, the channel and the reason, never a number or a group.
 */
export const deliveryNotificationShape = z.object({
  kind: z.literal("delivery"),
  id: z.uuid(),
  alert: z.string(),
  channel: z.string(),
  metric: z.string(),
  reason: channelFailure,
  /** The reason in words, with what to do about it. */
  message: z.string(),
  /** Nobody knows whether it arrived. */
  uncertain: z.boolean(),
  link: z.string().nullable(),
  link_target: linkTarget,
  created_at: z.string(),
  read_at: z.string().nullable(),
});
/**
 * Told to the owner of an app: people gained a permission of it that its file marks
 * `sensitive`. Names as they are now, and never an address (access-sensitive.ts).
 */
export const accessNotificationShape = z.object({
  kind: z.literal("access"),
  id: z.uuid(),
  app: z.string(),
  app_label: z.string(),
  permission: z.string(),
  permission_label: z.string(),
  /** Who gained it, at most 20 names. Null is somebody without a name here. */
  people: z.array(z.string().nullable()),
  /** How many gained it at once. */
  count: z.number().int(),
  /** Who made the change, or null where nobody did or they have no name here. */
  by: z.string().nullable(),
  /** An administrator's change, a sign-in that met a rule, or a deployed file or policy. */
  cause: z.enum(["change", "sign_in", "reading"]),
  /**
   * The administrators without whose suspension in the 24 hours before it the change would
   * have been refused, at most 20 names. Null is somebody without a name here.
   */
  suspended: z.array(z.string().nullable()),
  suspended_count: z.number().int(),
  /** What happened, in one sentence. */
  message: z.string(),
  created_at: z.string(),
  read_at: z.string().nullable(),
});
const storedGain = accessNotificationShape
  .pick({
    app: true,
    app_label: true,
    permission: true,
    permission_label: true,
    count: true,
    cause: true,
    suspended_count: true,
  })
  .extend({
    people: z.array(z.string()),
    by: z.string().nullable(),
    suspended: z.array(z.string()),
  });
/** At most three names and how many others, or the number of `ones` where nobody has a name. */
function counted(
  names: readonly (string | null)[],
  count: number,
  [one, ones]: readonly [string, string],
) {
  const named = names.flatMap((name) => name ?? []).slice(0, 3);
  const others = count - named.length;
  return named.length === 0
    ? `${String(count)} ${count === 1 ? one : ones}`
    : [
        ...named,
        ...(others > 0
          ? [`${String(others)} ${others === 1 ? "other" : "others"}`]
          : []),
      ]
        .join(", ")
        .replace(/, ([^,]*)$/u, " and $1");
}
function gainMessage(told: {
  people: readonly (string | null)[];
  count: number;
  app_label: string;
  permission_label: string;
  by: string | null;
  cause: z.infer<typeof storedGain>["cause"];
  suspended: readonly (string | null)[];
  suspended_count: number;
}) {
  const who = counted(told.people, told.count, ["person", "people"]);
  const how = {
    change: `${told.by ?? "An administrator"} changed their access.`,
    sign_in: "They signed in, and a rule or an invitation gives it.",
    reading: "The project's files and policies give it.",
  }[told.cause];
  const suspended =
    told.suspended_count === 0
      ? ""
      : ` ${counted(told.suspended, told.suspended_count, ["administrator", "administrators"])} ${told.suspended_count === 1 ? "was" : "were"} suspended shortly before.`;
  return `${who} can now do this in ${told.app_label}: ${told.permission_label}. ${how}${suspended}`;
}
/**
 * One entry of the inbox: the rows of one alert rule, period, metric and
 * severity on this page, or a single row that is not an alert. A rule and period of null mean the
 * entry is that one row.
 */
export const inboxMessage = z.object({
  rule: z.string().nullable(),
  period: z.string().nullable(),
  ids: z.array(z.uuid()),
  unread: z.number().int().nonnegative(),
  /** The newest email or Slack message of this entry that did not arrive, per channel, with the reason in words. */
  undelivered: z
    .array(
      z.object({
        channel: z.enum(["email", "slack"]),
        reason: z.string(),
        message: z.string(),
        /** Nobody knows whether it arrived. */
        uncertain: z.boolean(),
      }),
    )
    .optional(),
});
export const inboxAnswer = z.object({
  notifications: z.array(
    z.discriminatedUnion("kind", [
      notificationShape,
      questionNotificationShape,
      deliveryNotificationShape,
      accessNotificationShape,
    ]),
  ),
  /** The rows of this page grouped per alert rule, period, metric and severity, in order of first appearance. */
  messages: z.array(inboxMessage).optional(),
  unread_count: z.number(),
  next_cursor: z.string().nullable(),
});
/**
 * The inbox is a person's own: not a service account, and not a declared
 * app's token, which the guide does not let read it.
 */
function person(principal: Principal, writing = false) {
  if (
    principal.kind !== "person" ||
    (principal.client_id !== null &&
      appOfClient(principal.client_id) !== null) ||
    (writing && principal.impersonation)
  )
    throw new ServiceError(403, "forbidden", "Use your own person sign-in.");
}
function explaining({ name, label, fields }: CatalogAction) {
  const text = fields.find((field) => field.name === "text");
  return {
    name,
    label,
    ...(text?.min !== undefined && { min: text.min }),
    ...(text?.max !== undefined && { max: text.max }),
  };
}

export function createNotifications(
  pool: Pick<pg.Pool, "query">,
  deps: {
    authorizer: Authorizer;
    datasets: DatasetCatalog;
    audit: AuditLog;
    gitSha: string;
    actions?: readonly CatalogAction[];
    /** What the web app serves, so each item's link resolves (links.ts). */
    ui: Ui;
    /** Of these questions, the ones the principal may see now (the questions service). */
    questionsVisibleTo?: (
      principal: Principal,
      ids: readonly string[],
    ) => Promise<ReadonlySet<string>>;
    /**
     * What says whether an assistant may see a metric's value and an alert's
     * filtered fields. Without it an assistant is told of no alert.
     */
    assistant?: {
      pool: Parameters<typeof maskedAlertFields>[0]["pool"];
      queries: AssistantAlertDeps["queries"];
    };
  },
) {
  const { ui } = deps;
  /**
   * Which alert notices are left out whole for this assistant, so that neither
   * the list nor a count tells of one: by metric, by rule, where it filters on a
   * field withheld from them, and by a tag the notice showed in the clear.
   * Nothing for a person.
   */
  async function keptFrom(principal: Principal) {
    const nothing = { metrics: [], rules: [], tags: [], all: false };
    if (!isAssistant(deps.authorizer, principal)) return nothing;
    const { assistant } = deps;
    if (assistant === undefined) return { ...nothing, all: true };
    const { rows: told } = await pool.query<{
      metric: string | null;
      unmasked_tags: string[];
    }>(
      "select distinct metric,unmasked_tags from notification where recipient_user_id=$1 and inbox_visible and kind in ('alert','delivery')",
      [principal.id],
    );
    const metrics = await hiddenFromAssistant(
      {
        pool,
        authorizer: deps.authorizer,
        datasets: deps.datasets,
        queries: assistant.queries,
      },
      principal,
      told.map(({ metric }) => metric),
    );
    // Only what the ceiling takes: a tag masked for the person too is told of
    // as to them, with its values withheld.
    const tags = await tagsTaken(deps.authorizer, principal, [
      ...new Set(told.flatMap((item) => item.unmasked_tags)),
    ]);
    const { rows: filtered } = await pool.query<{
      name: string;
      filters: { field: string }[];
    }>(
      `select 'personal_'||replace(id::text,'-','') as name,filters from personal_alert_rule where user_id=$1 and jsonb_array_length(coalesce(filters,'[]'::jsonb))>0
       union all select 'team_'||replace(id::text,'-',''),filters from team_alert_rule where jsonb_array_length(coalesce(filters,'[]'::jsonb))>0`,
      [principal.id],
    );
    const masked = await fieldsTaken(
      { pool: assistant.pool, authorizer: deps.authorizer },
      principal,
      filtered.flatMap(({ filters }) => filters.map(({ field }) => field)),
    );
    return {
      metrics: [...metrics],
      rules: filtered
        .filter(({ filters }) => filters.some((f) => masked.has(f.field)))
        .map(({ name }) => name),
      tags: [...tags],
      all: false,
    };
  }
  /** Whether anything is left out at all. */
  const keeps = ({
    metrics,
    rules,
    tags,
    all,
  }: Awaited<ReturnType<typeof keptFrom>>) =>
    all || metrics.length + rules.length + tags.length > 0;
  /** The condition on `notification` for `keptFrom`, whose values start at $`at`. */
  const notKept = (at: number) =>
    ` and not coalesce(metric=any($${String(at)}::text[]),false) and not coalesce(rule=any($${String(at + 1)}::text[]),false) and not coalesce(unmasked_tags && $${String(at + 2)}::text[],false) and not ($${String(at + 3)}::boolean and kind in ('alert','delivery'))`;
  const keptValues = (kept: Awaited<ReturnType<typeof keptFrom>>) => [
    kept.metrics,
    kept.rules,
    kept.tags,
    kept.all,
  ];
  return {
    async list(
      principal: Principal,
      unread: boolean,
      cursor?: string,
      requestId?: string,
      metrics?: string[],
      windows?: readonly AlertWindow[],
      /** Narrows to one rule, one period or both. */
      of: { rule?: string; period?: string } = {},
    ) {
      person(principal);
      return auditedRead(
        deps.audit,
        "notifications",
        principal,
        principal.id,
        async () => {
          const kept = keptValues(await keptFrom(principal));
          const { rows: listed } = await pool.query<{
            [key: string]: unknown;
            kind: "alert" | "question" | "delivery" | "access";
            question_id: string | null;
            metric: string;
            label: string | null;
            withheld: boolean;
            catalog_sync_id: string | null;
            semantic_source_digest: string | null;
            follow_up_type: string | null;
            can_explain: boolean | null;
            unmasked_tags: string[];
          }>(
            `select id,kind,question_id,question_event,question_label,(select q.title from question q where q.id=notification.question_id) as question_title,
              rule,coalesce(team_alert_label,personal_alert_label) as label,team_role as team,severity,metric,period::text,"group",value::text,change::text,withheld,link,follow_up,catalog_sync_id,semantic_source_digest,unmasked_tags,
              f.follow_up_type,f.can_explain,created_at,read_at
              from notification left join lateral (
                select r.type as follow_up_type,
                  (not v.hidden and v.fields->>'status'='open' and v.fields->>'assignee'=$1) as can_explain
                from record r join record_version v on v.record_id=r.id
                where r.id=notification.follow_up order by v.version desc limit 1
              ) f on true
              where recipient_user_id=$1 and inbox_visible and (not $2 or read_at is null)
              and ($6::boolean or personal_rule_id is null)
              and ($9::boolean or kind<>'delivery')
              and ($4::text[] is null or metric=any($4::text[]))
              and ($5::jsonb is null or exists (
                select from jsonb_to_recordset($5::jsonb) as active(rule text, metric text, period date)
                where (active.rule,active.metric,active.period)=(notification.rule,notification.metric,notification.period)
              ))
              and ($7::text is null or rule=$7)
              and ($8::date is null or period=$8)
              and ($3::uuid is null or (created_at,id)<(select created_at,id from notification where id=$3 and recipient_user_id=$1 and inbox_visible and ($6::boolean or personal_rule_id is null)))
              ${notKept(10)}
              order by created_at desc,id desc limit 51`,
            [
              principal.id,
              unread,
              cursor ?? null,
              metrics ?? null,
              windows === undefined ? null : JSON.stringify(windows),
              !principal.impersonation,
              of.rule ?? null,
              of.period ?? null,
              principal.roles.includes("admin"),
              ...kept,
            ],
          );
          const rows = listed.filter((row) => row.kind === "alert");
          const questionIds = [
            ...new Set(listed.flatMap(({ question_id: id }) => id ?? [])),
          ];
          const visibleQuestions =
            questionIds.length && deps.questionsVisibleTo
              ? await deps.questionsVisibleTo(principal, questionIds)
              : new Set<string>();
          const personalDetail = new Set<string>();
          const allowed = new Map<
            string,
            { generation: string; digest: string }
          >();
          for (const metric of new Set(
            rows
              .filter((row) => !row.withheld && row.catalog_sync_id !== null)
              .map((row) => row.metric),
          )) {
            const { resources, catalogSyncId, sourceDigest, rowScoped } =
              await metricResources(pool, deps.datasets, metric, deps.gitSha);
            if (
              !rowScoped &&
              sourceDigest !== null &&
              resources.length &&
              rows.some(
                (row) =>
                  row.metric === metric &&
                  row.catalog_sync_id === catalogSyncId &&
                  row.semantic_source_digest === sourceDigest &&
                  !row.withheld,
              ) &&
              (
                await authorizeInChunks(
                  deps.authorizer,
                  principal,
                  "query",
                  resources,
                )
              ).every(Boolean)
            ) {
              allowed.set(metric, {
                generation: catalogSyncId,
                digest: sourceDigest,
              });
              if (
                rows.some((row) => row.metric === metric && row.label !== null)
              ) {
                const primary = resources.find(
                  ({ id }) => id === metric.split(".")[0],
                );
                if (
                  primary &&
                  (
                    await deps.authorizer.authorize(principal, "describe", [
                      primary,
                    ])
                  )[0] === true
                )
                  personalDetail.add(metric);
              }
            }
          }
          const current =
            allowed.size === 0
              ? null
              : (
                  await pool.query<{ id: string; git_sha: string }>(
                    CURRENT_CATALOG,
                  )
                ).rows[0];
          for (const row of rows)
            if (
              row.withheld ||
              (row.label !== null && !personalDetail.has(row.metric)) ||
              row.catalog_sync_id === null ||
              current?.git_sha !== deps.gitSha ||
              row.catalog_sync_id !== current.id ||
              row.catalog_sync_id !== allowed.get(row.metric)?.generation ||
              row.semantic_source_digest !== allowed.get(row.metric)?.digest
            )
              Object.assign(row, {
                group: {},
                value: null,
                change: null,
                withheld: true,
                follow_up: null,
                follow_up_type: null,
              });
          // A notification shows its value only while every policy tag it
          // shows in the clear may still be unmasked by its reader.
          const masked = await maskedNow(
            deps.authorizer,
            principal,
            rows.filter((row) => !row.withheld),
          );
          for (const row of rows)
            if (
              !row.withheld &&
              row.unmasked_tags.some((tag) => masked.has(tag))
            )
              Object.assign(row, {
                group: {},
                value: null,
                change: null,
                withheld: true,
                follow_up: null,
                follow_up_type: null,
              });
          const count = await pool.query<{ count: number }>(
            `select count(*)::int as count from notification where recipient_user_id=$1 and inbox_visible and read_at is null and ($2::text[] is null or metric=any($2::text[])) and ($3::boolean or personal_rule_id is null) and ($4::boolean or kind<>'delivery')${notKept(5)}`,
            [
              principal.id,
              metrics ?? null,
              !principal.impersonation,
              principal.roles.includes("admin"),
              ...kept,
            ],
          );
          const page = rows.filter((row) => listed.indexOf(row) < 50);
          const explainableTypes = new Set(
            page
              .filter((row) => !row.withheld && row.can_explain)
              .map((row) => row.follow_up_type),
          );
          const candidates = principal.impersonation
            ? []
            : (deps.actions ?? []).filter(
                ({ target }) =>
                  "records" in target &&
                  "explanation" in target &&
                  target.explanation !== undefined &&
                  explainableTypes.has(target.records),
              );
          const grants = await mayRunEach(
            deps.authorizer,
            principal,
            candidates,
            deps.actions ?? [],
          );
          const alerts = new Map(
            page
              .map((row) => {
                const { label, ...stored } = notificationShape
                  .omit({ link: true, link_target: true })
                  .extend({
                    link: z.string(),
                    label: z.string().nullable(),
                    created_at: z.date(),
                    read_at: z.date().nullable(),
                  })
                  .parse(row);
                const action =
                  !row.withheld && row.can_explain
                    ? candidates.find(
                        ({ target }, index) =>
                          grants[index] === true &&
                          "records" in target &&
                          target.records === row.follow_up_type,
                      )
                    : undefined;
                // A team alert's label describes its dataset to every member, so it
                // goes the moment this reader can no longer describe that dataset.
                const describable =
                  typeof row.team !== "string" ||
                  personalDetail.has(row.metric);
                return {
                  ...stored,
                  ...resolveStored(ui, stored.link),
                  ...(label !== null && describable && { label }),
                  ...(action && { follow_up_action: explaining(action) }),
                  created_at: stored.created_at.toISOString(),
                  read_at: stored.read_at?.toISOString() ?? null,
                };
              })
              .map((notice) => [notice.id, notice]),
          );
          const gains = new Map(
            listed.flatMap((row) =>
              row.kind === "access"
                ? [[row.id as string, storedGain.parse(row.group)] as const]
                : [],
            ),
          );
          const names = new Map(
            gains.size === 0
              ? []
              : (
                  await pool.query<{ id: string; name: string }>(
                    `select id,name from "user" where id=any($1)`,
                    [
                      [...gains.values()].flatMap(
                        ({ people, by, suspended }) => [
                          ...people,
                          ...suspended,
                          ...(by === null ? [] : [by]),
                        ],
                      ),
                    ],
                  )
                ).rows.map(({ id, name }) => [id, ownName(name)] as const),
          );
          const notifications = listed.slice(0, 50).map((row) => {
            const alert = alerts.get(row.id as string);
            if (alert) return alert;
            if (row.kind === "delivery") {
              const told = z
                .object({
                  alert: z.string(),
                  channel: z.string(),
                  reason: channelFailure,
                })
                .parse(row.group);
              return deliveryNotificationShape.parse({
                kind: "delivery",
                id: row.id,
                ...told,
                metric: row.metric,
                message: CHANNEL_FAILURES[told.reason].message,
                uncertain: CHANNEL_FAILURES[told.reason].uncertain ?? false,
                ...alertLink(ui, told.alert, row.link as string),
                created_at: (row.created_at as Date).toISOString(),
                read_at: (row.read_at as Date | null)?.toISOString() ?? null,
              });
            }
            const gain = gains.get(row.id as string);
            if (gain !== undefined) {
              const told = {
                ...gain,
                people: gain.people.map((id) => names.get(id) ?? null),
                suspended: gain.suspended.map((id) => names.get(id) ?? null),
                by: gain.by === null ? null : (names.get(gain.by) ?? null),
              };
              return accessNotificationShape.parse({
                kind: "access",
                id: row.id,
                ...told,
                message: gainMessage(told),
                created_at: (row.created_at as Date).toISOString(),
                read_at: (row.read_at as Date | null)?.toISOString() ?? null,
              });
            }
            const visible =
              row.question_id !== null && visibleQuestions.has(row.question_id);
            return questionNotificationShape.parse({
              kind: "question",
              id: row.id,
              event: row.question_event,
              question_id: row.question_id,
              title: visible ? row.question_title : null,
              resource_label: visible ? row.question_label : null,
              withheld: !visible,
              ...resolveStored(ui, row.link as string),
              created_at: (row.created_at as Date).toISOString(),
              read_at: (row.read_at as Date | null)?.toISOString() ?? null,
            });
          });
          const counted = count.rows[0];
          if (!counted) throw new Error("Missing inbox count");
          const messages: z.infer<typeof inboxMessage>[] = [];
          const byKey = new Map<string, z.infer<typeof inboxMessage>>();
          for (const notice of notifications) {
            // An alert edited within the period keeps its rule name: what it
            // said before the edit is an entry of its own.
            const key =
              notice.kind === "alert"
                ? [
                    notice.rule,
                    notice.period,
                    notice.metric,
                    notice.severity,
                  ].join("\u0000")
                : null;
            const entry: z.infer<typeof inboxMessage> =
              notice.kind === "alert" && key !== null
                ? (byKey.get(key) ?? {
                    rule: notice.rule,
                    period: notice.period,
                    ids: [],
                    unread: 0,
                  })
                : { rule: null, period: null, ids: [], unread: 0 };
            if (key !== null) byKey.set(key, entry);
            if (entry.ids.length === 0) messages.push(entry);
            entry.ids.push(notice.id);
            if (notice.read_at === null) entry.unread += 1;
          }
          // The newest send of each entry and channel that the person did not
          // end by their own choice. Immediate messages are events of the
          // message queue, a digest's items rows of the older one.
          const { rows: sends } = await pool.query<{
            id: string;
            channel: "email" | "slack";
            arrived: boolean;
            reason: string;
            message_limit: AlertMaxMessages | null;
          }>(
            `select distinct on (id,channel) id,channel,arrived,reason,message_limit from (
              select n.id,e.channel,e.status='done' as arrived,e.sequence,coalesce(e.attempted_at,e.created_at) as at,
                  case when e.status='cancelled' then 'expired'
                    when e.reason='sender_failed' and e.released_at is null then 'not_reviewed' else e.reason end as reason,
                  e.state->'message_limit' as message_limit
                from notification n
                join alert_message m on (m.recipient_user_id,m.rule,m.period)=(n.recipient_user_id,n.rule,n.period)
                join alert_message_event e on e.message_id=m.id and e.state->>'metric'=n.metric and e.state->>'severity'=n.severity
                where n.id=any($2::uuid[]) and n.recipient_user_id=$1 and n.kind='alert'
                  and (e.status in ('done','failed') or (e.status='cancelled' and m.withdrawn_at is null))
              union all
              select n.id,d.channel,d.status='done',0,coalesce(d.attempted_at,d.due_at),d.reason,null
                from notification n
                join notification o on (o.recipient_user_id,o.rule,o.metric,o.period,o.severity,o.kind)=(n.recipient_user_id,n.rule,n.metric,n.period,n.severity,n.kind)
                join notification_delivery d on d.notification_id=o.id and d.channel in ('email','slack') and d.status in ('done','failed')
                where n.id=any($2::uuid[]) and n.recipient_user_id=$1 and n.kind='alert'
              ) s where reason is null or reason not in ('channel_disabled','recipient_unavailable')
              order by id,channel,at desc,sequence desc,arrived,reason`,
            [principal.id, messages.flatMap(({ ids }) => ids.slice(0, 1))],
          );
          for (const entry of messages) {
            const undelivered = sends.flatMap((send) => {
              // Held back by the alert's own limit: the inbox has the value.
              const failure =
                send.reason === "message_limit" && send.message_limit
                  ? { message: limitReached(send.message_limit) }
                  : PERSON_FAILURES[send.reason];
              return send.id !== entry.ids[0] || send.arrived || !failure
                ? []
                : [
                    {
                      channel: send.channel,
                      reason: send.reason,
                      message: failure.message,
                      uncertain:
                        "uncertain" in failure && failure.uncertain === true,
                    },
                  ];
            });
            if (undelivered.length > 0) entry.undelivered = undelivered;
          }
          return {
            answer: {
              notifications,
              messages,
              unread_count: counted.count,
              next_cursor:
                listed.length > 50 ? (notifications.at(-1)?.id ?? null) : null,
            },
            rows: notifications.length,
          };
        },
        requestId,
      );
    },
    async count(principal: Principal, requestId?: string) {
      person(principal);
      return auditedRead(
        deps.audit,
        "notifications",
        principal,
        principal.id,
        async () => {
          const { rows } = await pool.query<{ unread_count: number }>(
            `select count(*)::int as unread_count from notification where recipient_user_id=$1 and inbox_visible and read_at is null and ($2::boolean or personal_rule_id is null) and ($3::boolean or kind<>'delivery')${notKept(4)}`,
            [
              principal.id,
              !principal.impersonation,
              principal.roles.includes("admin"),
              ...keptValues(await keptFrom(principal)),
            ],
          );
          if (!rows[0]) throw new Error("Missing inbox count");
          return { answer: rows[0], rows: 1 };
        },
        requestId,
      );
    },
    async readAll(principal: Principal, requestId: string) {
      person(principal, true);
      const kept = await keptFrom(principal);
      const values = [principal.id, requestId, principal.via, principal.roles];
      // What an assistant is not told of stays unread, so where there is some,
      // each of the rest is marked by itself. One the inbox never shows cannot be
      // marked, for anybody.
      const each = keeps(kept);
      const { rows } = await pool
        .query<{ read: boolean; marked: number }>(
          each
            ? `select coalesce(bool_and(notification_read($1,id,$2,$3,$4)),true) as read,count(*)::int as marked from notification where recipient_user_id=$1 and inbox_visible and read_at is null${notKept(5)}`
            : "select notification_read($1,null,$2,$3,$4) as read",
          each ? [...values, ...keptValues(kept)] : values,
        )
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      if (!rows[0]?.read) throw unavailable();
      // With none left to mark, nothing else puts the request on record.
      if (each && rows[0].marked === 0)
        await deps.audit
          .record({
            principal,
            requestId,
            resource: { kind: "notifications", id: principal.id },
            action: "read_all",
            decision: "allow",
            status: "ok",
          })
          .catch((cause: unknown) => {
            throw unavailable(cause);
          });
      return { read: true };
    },
    async read(principal: Principal, id: string, requestId: string) {
      person(principal, true);
      // One left out of an assistant's inbox is not there for it to mark.
      const kept = await keptFrom(principal);
      if (keeps(kept)) {
        const { rows: told } = await pool.query(
          `select 1 from notification where id=$2 and recipient_user_id=$1${notKept(3)}`,
          [principal.id, id, ...keptValues(kept)],
        );
        if (told.length === 0) throw notFound("not_found");
      }
      const { rows } = await pool.query<{ read: boolean }>(
        "select notification_read($1,$2,$3,$4,$5) as read",
        [principal.id, id, requestId, principal.via, principal.roles],
      );
      if (!rows[0]?.read) throw notFound("not_found");
      return { read: true };
    },
  };
}

/**
 * How long a check waits before each further try when something failed that can
 * pass, such as a short outage. The database keeps the tries and the time, so a
 * restart does too. Repeating a check says nothing twice: the period stays that
 * of `requested_at`, and the inbox and the queues know what they told.
 */
const RETRY_AFTER = ["1 minute", "5 minutes", "15 minutes"] as const;

/**
 * The pending checks that may be evaluated now. Every check waits until the
 * current catalog is this version's ($1), as after a deploy: under another
 * version's it would find no metric and end without a word. A saved alert is
 * then checked at once, also while a data run works. A data run asks for its
 * check when it publishes and writes its catalog after that, so its check
 * waits for that catalog too: evaluated before, a message would name a
 * generation the same run replaces. A run that ended, or whose runner is gone,
 * writes none, and its check goes ahead on the current one.
 * A check that waits for any of this, or for another try, takes no place.
 */
const DUE_CHECKS = `select c.id,c.datasets,c.requested_at,c.personal_rule_id,c.team_rule_id,c.attempts,c.failures
  from alert_check c left join run r on r.id=c.run_id
  where c.status='pending' and (c.not_before is null or c.not_before<=now())
    and exists (select from (${CURRENT_CATALOG}) current where current.git_sha=$1)
    and (c.run_id is null or ${RUN_STATUS}<>'running' or exists (
      select from catalog_sync s where s.run_id=r.id and s.status in ('passed','skipped')))
  order by c.requested_at,c.id limit 20`;

export function createAlertChecks(deps: {
  pool: pg.Pool;
  gitSha: string;
  listener: () => Promise<pg.PoolClient>;
  rules: readonly CatalogAlertRule[];
  notificationChannels?: readonly string[];
  alerts: Pick<ReturnType<typeof createAlertService>, "evaluate"> &
    Partial<Pick<ReturnType<typeof createAlertService>, "evaluatePersonal">>;
  owners: MetricOwners;
  datasets: DatasetCatalog;
  authorizer: Authorizer;
  audit: AuditLog;
  records: RecordStore;
  logger: Logger;
  /** What the project serves; a tested notice's link follows it. */
  ui: Ui;
  /** The project's first day of the week, where a limit of messages a week starts over. */
  weekStarts?: string;
  /** Says whether a test by an assistant may tell of a rule's metric. */
  queries?: AssistantAlertDeps["queries"];
  now?: () => Date;
}) {
  type Notice = {
    recipient: string;
    email: string;
    rule: string;
    severity: CatalogAlertRule["severity"];
    metric: string;
    period: string;
    group: Record<string, string | boolean | null>;
    value: string | null;
    change: number | null;
    withheld: boolean;
    link: string;
    follow_up: string | null;
    /** The policy tags the notice shows in the clear, kept with the notification. */
    unmasked_tags: string[];
  };
  async function recipients(check: string, owners?: readonly string[]) {
    const { rows } = await deps.pool.query<{ id: string; email: string }>(
      'select id,email from "user" where not banned and ($1::text[] is null or id=any($1)) order by id',
      [owners ?? null],
    );
    const people = [];
    let failures = 0;
    for (const user of rows) {
      try {
        const grant = await databaseRolesForUser(deps.pool, user.id);
        if (grant && grant.roles.length) people.push({ ...user, grant });
      } catch (error) {
        failures++;
        failure(check, "recipient", error);
      }
    }
    return { people, failures, followed: new Map<string, Set<string>>() };
  }
  const weekStarts = z.enum(WEEK_STARTS).parse(deps.weekStarts ?? "monday");
  const messageLimit = ({ max_messages: limit }: CatalogAlertRule) =>
    limit ? { ...limit, week_starts: weekStarts } : null;
  type Recipients = Awaited<ReturnType<typeof recipients>>;
  function failure(check: string, rule: string, error: unknown) {
    deps.logger.error("Alert operation failed", {
      check_id: check,
      rule,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
  async function evaluate(
    rule: CatalogAlertRule,
    check: string,
    asOf: Date,
    recipients: Recipients,
    preview?: Principal,
    personal?: { id: string; owner: string; revision: string },
    team?: { id: string; role: string; revision: string },
  ): Promise<{
    notices: Notice[];
    /** Per recipient with a notice, what this evaluation gives their message. */
    states: Map<string, { period: string; state: AlertMessageState }>;
    evaluated: number;
    failures: number;
    /** How many of the failures no later try can mend. */
    lasting: number;
    catalogSyncId: string | null;
    sourceDigest: string | null;
    rowScoped: boolean;
  }> {
    const metric = `${rule.metric.dataset}.${rule.metric.metric}`;
    let { people } = recipients;
    if (team) {
      const muted = await deps.pool.query<{ user_id: string }>(
        "select user_id from team_alert_mute where rule_id=$1",
        [team.id],
      );
      const excluded = new Set(muted.rows.map((row) => row.user_id));
      people = people.filter(
        (user) =>
          user.grant.roles.includes(team.role) && !excluded.has(user.id),
      );
    }
    let candidates: Set<string>;
    let roles: string[];
    const named = new Set<string>();
    if (personal) {
      candidates = new Set([personal.owner]);
      roles = [];
    } else {
      const followed = rule.notify.filter(
        (name): name is "owner" | "followers" =>
          name === "owner" || name === "followers",
      );
      const key = JSON.stringify([metric, followed]);
      candidates = recipients.followed.get(key) ?? new Set();
      if (!recipients.followed.has(key)) {
        candidates = new Set(
          await deps.owners.recipients(metric, followed, true),
        );
        recipients.followed.set(key, candidates);
      }
      roles = [];
      for (const target of rule.notify) {
        if (target === "owner" || target === "followers") continue;
        // A channel is a reader of its own, never a role a person holds.
        if (channelOf(target) !== null) continue;
        if (target.startsWith("person:"))
          named.add(target.slice("person:".length));
        else roles.push(target);
      }
    }
    const {
      resources,
      catalogSyncId,
      sourceDigest,
      rowScoped,
      calculationDigest,
    } = await metricResources(deps.pool, deps.datasets, metric, deps.gitSha);
    if (calculationDigest === null)
      return {
        notices: [],
        states: new Map(),
        evaluated: 0,
        failures: resources.length ? 1 : 0,
        lasting: 0,
        catalogSyncId,
        sourceDigest,
        rowScoped,
      };
    let evaluated = 0;
    let failures = 0;
    let lasting = 0;
    const notices: Notice[] = [];
    const states = new Map<
      string,
      { period: string; state: AlertMessageState }
    >();
    // A state that tells nothing but that the alert fired, as a withheld notice.
    const withheld: AlertMessageState = {
      metric,
      severity: rule.severity,
      format: null,
      withheld: true,
      over_count: 0,
      over: [],
      unmasked_tags: [],
      catalog_sync_id: catalogSyncId,
      semantic_source_digest: calculationDigest,
      personal_rule_id: personal?.id ?? null,
      team_rule_id: team?.id ?? null,
      rule_revision: personal?.revision ?? team?.revision ?? null,
      message_limit: messageLimit(rule),
    };
    const denied: typeof people = [];
    const triggered = new Map<string, Notice>();
    for (const user of people) {
      const grant = user.grant;
      const viaOwnerFollowerOrRole =
        candidates.has(user.id) ||
        roles.some((role) => grant.roles.includes(role));
      if (!viaOwnerFollowerOrRole && !named.has(user.id)) continue;
      const principal: Principal = {
        ...grant,
        id: user.id,
        kind: "person",
        via: preview ? "alert_test" : "alert_check",
        ...(preview
          ? { alert_test: { actor: preview, request_id: check } }
          : {}),
        client_id: check,
        nobody_calls: true,
      };
      try {
        let allowed = false;
        try {
          await auditedRead(
            deps.audit,
            "alert_check_recipient",
            principal,
            rule.name,
            async () => {
              if (
                !(
                  await authorizeInChunks(
                    deps.authorizer,
                    principal,
                    "query",
                    resources,
                  )
                ).every(Boolean)
              )
                throw notFound("not_found");
              return { answer: true, rows: 0 };
            },
          );
          allowed = true;
        } catch (error) {
          if (!(error instanceof ServiceError && error.status === 404))
            throw error;
        }
        if (!allowed) {
          if (viaOwnerFollowerOrRole) denied.push(user);
          continue;
        }
        evaluated++;
        const shown = new Set<string>();
        const answers =
          personal || team
            ? await deps.alerts.evaluatePersonal?.(
                principal,
                personal?.owner ?? user.id,
                rule,
                asOf,
                calculationDigest,
                shown,
              )
            : await deps.alerts.evaluate(
                principal,
                [rule.name],
                asOf,
                undefined,
                calculationDigest,
                shown,
              );
        if (!answers) throw new Error("Personal alert evaluator unavailable");
        // Overtaken by a newer catalog, the evaluation answers nothing, which
        // must not pass for a number within its limit.
        if (answers.length === 0) {
          const { rows } = await deps.pool.query<{ id: string }>(
            CURRENT_CATALOG,
          );
          if (rows[0]?.id !== catalogSyncId)
            throw new Error("A newer catalog was published during the check");
        }
        // Each recipient's values come from their own query, masked for them.
        // A metric masked for this recipient evaluates to null and never
        // triggers, and a query masking refused, on a breakdown dimension
        // for one, has no groups at all. Either way they are told as a
        // recipient without access is, with the value withheld, never the
        // real value another recipient saw.
        if (
          viaOwnerFollowerOrRole &&
          answers.some((answer) =>
            answer.masked_fields?.some(
              (entry) => entry.field === metric || entry.mask === undefined,
            ),
          )
        )
          denied.push(user);
        for (const answer of answers) {
          const over = rankGroups(
            answer.when,
            answer.groups.filter((group) => group.triggered),
            answer.expected,
          );
          if (over.length > 0)
            states.set(user.id, {
              period: answer.period.start,
              state: rowScoped
                ? withheld
                : withOver(
                    {
                      ...withheld,
                      withheld: false,
                      format: shortFormat(answer.format),
                      unmasked_tags: [...shown].sort(),
                    },
                    over,
                  ),
            });
          for (const group of answer.groups.filter(
            (group) => group.triggered,
          )) {
            const notice: Notice = {
              recipient: user.id,
              email: user.email,
              rule: rule.name,
              severity: rule.severity,
              metric,
              period: answer.period.start,
              group: rowScoped ? {} : group.by,
              value: rowScoped ? null : group.value,
              change: rowScoped ? null : group.change,
              withheld: rowScoped,
              link: `/catalog/metrics/${rule.metric.dataset}/${rule.metric.metric}`,
              follow_up: null,
              unmasked_tags: rowScoped ? [] : [...shown].sort(),
            };
            if (rowScoped && triggered.has(user.id)) continue;
            notices.push(notice);
            triggered.set(
              rowScoped
                ? user.id
                : JSON.stringify(Object.entries(group.by).sort()),
              notice,
            );
          }
        }
      } catch (error) {
        failures++;
        if (error instanceof TooManyGroups) lasting++;
        failure(check, rule.name, error);
      }
    }
    if (personal || team || rowScoped || triggered.size === 0)
      return {
        notices,
        states,
        evaluated,
        failures,
        lasting,
        catalogSyncId,
        sourceDigest,
        rowScoped,
      };
    const first = triggered.values().next().value;
    if (!first) throw new Error("Missing triggered alert");
    for (const user of denied) {
      states.set(user.id, { period: first.period, state: withheld });
      notices.push({
        ...first,
        recipient: user.id,
        email: user.email,
        group: {},
        value: null,
        change: null,
        withheld: true,
        follow_up: null,
        unmasked_tags: [],
      });
    }
    return {
      notices,
      states,
      evaluated,
      failures,
      lasting,
      catalogSyncId,
      sourceDigest,
      rowScoped,
    };
  }
  /**
   * Queues a project alert for each Slack channel it names. A channel that may
   * not have it gets nothing, and the admins hear why. A number that could not
   * be read now fails the check, which reads it again; after its `last` try the
   * admins hear of that too.
   */
  async function queueForChannels(
    client: pg.PoolClient,
    check: { id: string; requested_at: Date },
    rule: CatalogAlertRule,
    last: boolean,
  ): Promise<{ failures: number; lasting: number }> {
    let failures = 0;
    let lasting = 0;
    if (deps.notificationChannels?.includes("slack") !== true)
      return { failures, lasting };
    const metric = `${rule.metric.dataset}.${rule.metric.metric}`;
    /** Keeps why the channel gets nothing, or forgets it when it can be read. */
    const refuse = (channel: string, why: ChannelRefusal | null) =>
      client.query("select alert_channel_refused($1,$2,$3,$4,$5)", [
        check.id,
        channel,
        rule.name,
        metric,
        why,
      ]);
    for (const channel of new Set(
      rule.notify.flatMap((t) => channelOf(t) ?? []),
    ))
      try {
        const read = await readForChannel(
          deps,
          rule,
          channel,
          check.id,
          check.requested_at,
        );
        if (read.refused === "unavailable")
          throw new Error("Channel read unavailable");
        await refuse(channel, read.refused);
        if (read.refused === "too_many_groups") {
          failures++;
          lasting++;
        }
        if (read.refused !== null) continue;
        const { answer } = read;
        const over = rankGroups(
          answer.when,
          answer.groups.filter((group) => group.triggered),
          answer.expected,
        );
        if (over.length === 0) continue;
        const state = withOver(
          {
            metric,
            severity: rule.severity,
            format: shortFormat(answer.format),
            withheld: false,
            unmasked_tags: [],
            catalog_sync_id: read.catalogSyncId,
            semantic_source_digest: read.sourceDigest,
            personal_rule_id: null,
            team_rule_id: null,
            rule_revision: null,
            message_limit: messageLimit(rule),
          },
          over,
        );
        await client.query("select alert_channel_queue($1,$2,$3,$4,$5)", [
          check.id,
          channel,
          rule.name,
          answer.period.start,
          JSON.stringify(state),
        ]);
      } catch (error) {
        failures++;
        failure(check.id, rule.name, error);
        if (last)
          await refuse(channel, "unavailable").catch((cause: unknown) => {
            failure(check.id, rule.name, cause);
          });
      }
    return { failures, lasting };
  }
  async function drain() {
    const client = await deps.pool.connect();
    let locked = false;
    try {
      locked =
        (
          await client.query<{ locked: boolean }>(
            "select pg_try_advisory_lock(hashtextextended('alert_check_worker',0)) as locked",
          )
        ).rows[0]?.locked === true;
      if (!locked) return;
      const { rows } = await client.query<{
        id: string;
        datasets: string[];
        requested_at: Date;
        personal_rule_id: string | null;
        team_rule_id: string | null;
        attempts: number;
        failures: number;
      }>(DUE_CHECKS, [deps.gitSha]);
      for (const check of rows) {
        let evaluated = 0;
        let failures = 0;
        // Failures no later try can mend: those each try meets again, and the
        // follow-ups that could not be opened, which only the first one opens.
        let lasting = 0;
        let followUps = check.failures;
        const retryAfter = RETRY_AFTER[check.attempts];
        const configured =
          check.personal_rule_id === null && check.team_rule_id === null
            ? deps.rules.filter((rule) =>
                check.datasets.includes(rule.metric.dataset),
              )
            : [];
        const deliveries: {
          rule: CatalogAlertRule;
          notice: Notice;
          id: string;
        }[] = [];
        try {
          const personal = check.team_rule_id
            ? []
            : await personalAlertRows(deps.pool, {
                datasets: check.datasets,
                target: check.personal_rule_id,
              });
          const teams = check.personal_rule_id
            ? []
            : await teamAlertRows(
                deps.pool,
                check.datasets,
                check.team_rule_id,
              );
          const boundOwner =
            check.personal_rule_id !== null ? personal[0]?.owner : undefined;
          if (check.personal_rule_id !== null && boundOwner === undefined) {
            await client.query(
              "update alert_check set status='passed',finished_at=now(),not_before=null where id=$1",
              [check.id],
            );
            continue;
          }
          const resolved = await recipients(
            check.id,
            configured.length > 0 || teams.length > 0
              ? undefined
              : personal.map(({ owner }) => owner),
          );
          failures += resolved.failures;
          for (const { rule, personal: scoped, team } of [
            ...configured.map((rule) => ({
              rule,
              personal: undefined,
              team: undefined,
            })),
            ...personal.map((entry) => ({
              rule: entry.rule,
              personal: entry,
              team: undefined,
            })),
            ...teams.map((entry) => ({
              rule: entry.rule,
              personal: undefined,
              team: entry,
            })),
          ]) {
            try {
              const result = await evaluate(
                rule,
                check.id,
                check.requested_at,
                resolved,
                undefined,
                scoped,
                team,
              );
              evaluated += result.evaluated;
              failures += result.failures;
              lasting += result.lasting;
              for (const [recipient, { period, state }] of result.states) {
                // The inbox rows of one person and their message are queued
                // together or not at all, so the next check sees them as new.
                const queued: typeof deliveries = [];
                try {
                  await client.query("begin");
                  for (const notice of result.notices) {
                    if (notice.recipient !== recipient) continue;
                    await client.query("savepoint notice");
                    try {
                      const applied = await client.query<{ id: string | null }>(
                        "select notification_apply($1,$2,$3) as id",
                        [
                          check.id,
                          recipient,
                          JSON.stringify({
                            ...notice,
                            ...(scoped && {
                              personal_rule_id: scoped.id,
                              personal_alert_revision: scoped.revision,
                            }),
                            ...(team && {
                              team_rule_id: team.id,
                              team_alert_revision: team.revision,
                            }),
                            catalog_sync_id: result.catalogSyncId,
                            semantic_source_digest: result.sourceDigest,
                            row_scope_subject: result.rowScoped
                              ? recipient
                              : null,
                          }),
                        ],
                      );
                      await client.query("release savepoint notice");
                      const id = applied.rows[0]?.id;
                      if (id) queued.push({ rule, notice, id });
                    } catch (error) {
                      await client.query("rollback to savepoint notice");
                      failures++;
                      failure(check.id, rule.name, error);
                    }
                  }
                  // Called without a new value too: a message still waiting
                  // then sends this evaluation instead of an older one.
                  await client.query(
                    "select alert_message_queue($1,$2,$3,$4,$5,$6,$7)",
                    [
                      check.id,
                      recipient,
                      rule.name,
                      period,
                      queued.map(({ id }) => id),
                      // A personal or team alert's limit is read there, with
                      // this day for its weeks.
                      JSON.stringify({ ...state, week_starts: weekStarts }),
                      deps.notificationChannels ?? ["inbox"],
                    ],
                  );
                  await client.query("commit");
                  deliveries.push(...queued);
                } catch (error) {
                  await client.query("rollback");
                  failures++;
                  failure(check.id, rule.name, error);
                }
              }
            } catch (error) {
              failures++;
              failure(check.id, rule.name, error);
            }
          }
          // A refused follow-up must never suppress a notification or another rule.
          const opened = new Map<string, string | null>();
          for (const { rule, notice, id: notificationId } of deliveries) {
            if (!rule.follow_up || notice.withheld) continue;
            const key = JSON.stringify([
              rule.name,
              notice.period,
              Object.entries(notice.group).sort(),
            ]);
            if (opened.has(key) && opened.get(key) === null) continue;
            try {
              let id = opened.get(key);
              if (!id) {
                opened.set(key, null);
                const { rows } = await deps.pool.query<{ id: string }>(
                  'select u.id from metric_owner o join "user" u on public.access_fold(u.email)=o.email where o.metric_key=$1 and not u.banned order by u.id limit 1',
                  [notice.metric],
                );
                const created = await deps.records.openAlertFollowUp(
                  check.id,
                  rule.name,
                  notice.period,
                  notice.group,
                  rule.follow_up.records,
                  rule.metric.metric,
                  rows[0]?.id ?? null,
                );
                if (!created) throw new Error("Missing follow-up id");
                id = created;
                opened.set(key, id);
              }
              const attached = await client.query<{ attached: boolean }>(
                "select notification_attach_follow_up($1,$2,$3) as attached",
                [check.id, notificationId, id],
              );
              if (!attached.rows[0]?.attached)
                throw new Error("Follow-up attachment refused");
            } catch (error) {
              followUps++;
              failure(check.id, rule.name, error);
            }
          }
        } catch (error) {
          failures++;
          failure(check.id, "recipients", error);
        }
        // After the people and outside their try: what keeps a person's read
        // from starting must not leave a channel without a message or a reason.
        for (const rule of configured) {
          const queued = await queueForChannels(
            client,
            check,
            rule,
            retryAfter === undefined,
          );
          failures += queued.failures;
          lasting += queued.lasting;
        }
        if (failures > lasting && retryAfter !== undefined) {
          await client.query(
            "update alert_check set attempts=attempts+1,not_before=now()+$2::interval,evaluated=$3,failures=$4 where id=$1 and status='pending'",
            [check.id, retryAfter, evaluated, followUps],
          );
          continue;
        }
        failures += followUps;
        await client.query(
          "update alert_check set status=$2,finished_at=now(),not_before=null,evaluated=$3,failures=$4 where id=$1",
          [check.id, failures ? "failed" : "passed", evaluated, failures],
        );
      }
    } finally {
      if (locked) {
        try {
          await client.query(
            "select pg_advisory_unlock(hashtextextended('alert_check_worker',0))",
          );
        } catch (error) {
          client.release(true);
          throw error;
        }
      }
      client.release();
    }
  }
  let stopped = true;
  let timer: ReturnType<typeof setInterval> | undefined;
  let listener: pg.PoolClient | undefined;
  let running: Promise<void> | undefined;
  const listenerError = (error: Error) => {
    const failed = listener;
    listener = undefined;
    failed?.removeListener("notification", wake);
    failed?.release(true);
    deps.logger.error("Alert listener failed; scan remains active", {
      error: error.name,
    });
  };
  const wake = () => {
    if (stopped) return;
    running ??= drain()
      .catch((error: unknown) => {
        deps.logger.error("Alert scan failed", {
          error: error instanceof Error ? error.name : typeof error,
        });
      })
      .finally(() => {
        running = undefined;
      });
  };
  return {
    drain,
    async test(
      principal: Principal,
      requestId: string,
      name: string,
      as?: string,
    ) {
      return auditedRead(
        deps.audit,
        "alert_test",
        {
          ...principal,
          via: "alert_test",
          alert_test: { actor: principal, request_id: requestId },
        },
        name,
        async () => {
          if (
            principal.impersonation ||
            !(await deps.authorizer.hasAdminPermission(principal, [
              "test_alerts",
            ]))
          )
            throw new ServiceError(
              403,
              "forbidden",
              "Only an admin can test an alert rule.",
            );
          const rule = deps.rules.find((rule) => rule.name === name);
          if (!rule) throw notFound("not_found");
          // As GET /alerts: an assistant is not told of a rule on a metric the
          // ceiling takes from it, and reads none of its values here.
          const watched = `${rule.metric.dataset}.${rule.metric.metric}`;
          const hidden = await hiddenFromAssistant(
            {
              pool: deps.pool,
              authorizer: deps.authorizer,
              datasets: deps.datasets,
              queries: deps.queries,
            },
            principal,
            [watched],
          );
          if (hidden.has(watched)) throw notFound("not_found");
          const resolved = await recipients(requestId);
          const result = await evaluate(
            rule,
            requestId,
            deps.now?.() ?? new Date(),
            resolved,
            principal,
          );
          const {
            resources: asked,
            catalogSyncId,
            rowScoped,
            calculationDigest,
          } = await metricResources(
            deps.pool,
            deps.datasets,
            `${rule.metric.dataset}.${rule.metric.metric}`,
            deps.gitSha,
          );
          let allowed =
            !rowScoped &&
            result.catalogSyncId !== null &&
            catalogSyncId === result.catalogSyncId &&
            asked.length > 0 &&
            (
              await authorizeInChunks(
                deps.authorizer,
                principal,
                "query",
                asked,
              )
            ).every(Boolean);
          const {
            rows: [current],
          } = await deps.pool.query<{ id: string; git_sha: string }>(
            CURRENT_CATALOG,
          );
          allowed =
            allowed &&
            current?.id === catalogSyncId &&
            current.git_sha === deps.gitSha;
          // A recipient's value reaches the admin only while every policy tag
          // it shows in the clear may be unmasked by the admin too.
          const maskedForActor = await maskedNow(
            deps.authorizer,
            principal,
            result.notices,
          );
          const unique = new Map<string, Notice>();
          for (const notice of result.notices) {
            if (
              (result.rowScoped || rowScoped) &&
              (!result.rowScoped ||
                !rowScoped ||
                !calculationDigest ||
                calculationDigest !== result.sourceDigest ||
                notice.recipient !== principal.id ||
                result.catalogSyncId !== current?.id ||
                current.git_sha !== deps.gitSha)
            )
              continue;
            const item =
              allowed &&
              !notice.unmasked_tags.some((tag) => maskedForActor.has(tag))
                ? notice
                : {
                    ...notice,
                    withheld: true,
                    value: null,
                    change: null,
                    group: {},
                    follow_up: null,
                    unmasked_tags: [],
                  };
            unique.set(
              JSON.stringify([
                item.recipient,
                item.rule,
                item.period,
                item.group,
              ]),
              item,
            );
          }
          // The tags stay with the stored notification; the preview names none.
          // The stored screen path is resolved as the inbox resolves it.
          const notifications = [...unique.values()].map((notice) => ({
            ...withoutTags(notice),
            ...resolveStored(deps.ui, notice.link),
          }));
          // What each channel would get, decided as at a send.
          const channels = [];
          let channelFailures = 0;
          for (const target of as === undefined ? rule.notify : []) {
            const channel = channelOf(target);
            if (channel === null) continue;
            const read = await readForChannel(
              deps,
              rule,
              channel,
              requestId,
              deps.now?.() ?? new Date(),
              { actor: principal, request_id: requestId },
            ).catch((error: unknown) => {
              channelFailures++;
              failure(requestId, rule.name, error);
              return { refused: "unavailable" as const };
            });
            channels.push({
              channel,
              would_send:
                read.refused === null &&
                read.answer.groups.some((group) => group.triggered),
              refused: read.refused,
            });
          }
          const matching =
            as === undefined
              ? notifications
              : notifications.filter(
                  (item) => item.email.toLowerCase() === as.toLowerCase(),
                );
          return {
            answer: {
              failures: result.failures + resolved.failures + channelFailures,
              channels,
              // Decided on the caller, not on the test's copy of them.
              notifications: mayCarryEmail(principal)
                ? matching
                : matching.map((item) => ({ ...item, email: undefined })),
            },
            rows: 0,
          };
        },
        requestId,
      );
    },
    async start() {
      if (!stopped) return;
      listener = await deps.listener();
      listener.on("notification", wake);
      listener.once("error", listenerError);
      try {
        await listener.query("listen alert_check");
      } catch (error) {
        const failed = listener;
        listener = undefined;
        failed.removeListener("notification", wake);
        failed.removeListener("error", listenerError);
        failed.release(true);
        throw error;
      }
      stopped = false;
      timer = setInterval(wake, 1000);
      wake();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
      await running;
      const client = listener;
      listener = undefined;
      if (client) {
        client.removeListener("notification", wake);
        client.removeListener("error", listenerError);
        let broken = true;
        try {
          await client.query("unlisten alert_check");
          broken = false;
        } finally {
          client.release(broken);
        }
      }
    },
  };
}
