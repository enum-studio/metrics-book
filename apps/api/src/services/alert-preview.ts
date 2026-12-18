import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { alertField, alertFilters, type AlertFilter } from "./alert-fields.js";
import {
  checkAlertFields,
  maskedAlertFields,
  type AlertFieldDeps,
} from "./alert-field-access.js";
import type { EvaluatedAlertRule } from "./alert-rule.js";
import { rankGroups, type AlertGroup } from "./alerts-arithmetic.js";
import type { AlertRead, AlertService } from "./alerts.js";
import { auditedRead } from "./audited-read.js";
import { invalidName } from "./audit-name.js";
import type { CatalogService } from "./catalog.js";
import {
  personalAlertInput,
  requireOwnAlertAccount,
  type createPersonalAlerts,
} from "./personal-alerts.js";
import { linkTo } from "./links.js";
import { DEFAULT_UI, type Ui } from "./ui.js";
import { notFound, ServiceError } from "./service-error.js";
import type { TeamAlerts } from "./team-alerts.js";

/** How many periods a preview reads at most, and by default. */
export const PREVIEW_PERIODS = { max: 12, default: 6 } as const;
/**
 * The queries a preview reads: one a period, two for a change rule, which
 * reads its comparison too. Reserved whole before the first one runs.
 */
export const previewCost = (
  when: Readonly<Record<string, unknown>>,
  periods: number,
) => periods * ("change" in when ? 2 : 1);

/** How many of the latest period's values a preview lists, ranked. */
export const PREVIEW_GROUPS = 50;

const draft = z.strictObject({
  metric: personalAlertInput.shape.metric,
  when: personalAlertInput.shape.when,
  grain: personalAlertInput.shape.grain,
  severity: personalAlertInput.shape.severity,
  label: personalAlertInput.shape.label.optional(),
  filters: alertFilters.optional(),
  by: alertField.nullable().optional(),
});
/**
 * What a preview reads: exactly one of a draft that is not saved, the
 * caller's own personal rule, a team rule they see, or a project rule by
 * name; and how many complete periods back, the latest last.
 */
/** The oldest first day a preview's `period` may name. */
const FIRST_PERIOD = "2000-01-01";

export const alertPreviewInput = z
  .strictObject({
    draft: draft.optional(),
    personal: z.uuid().optional(),
    team: z.uuid().optional(),
    rule: z.string().min(1).max(128).optional(),
    periods: z
      .number()
      .int()
      .min(1)
      .max(PREVIEW_PERIODS.max)
      .default(PREVIEW_PERIODS.default),
    /**
     * The first day of the latest period to read, as an alert's notification
     * names it, so a message opens on the numbers it was sent for. Absent,
     * the latest complete period.
     */
    period: z.iso.date().optional(),
  })
  .refine(
    (input) =>
      [input.draft, input.personal, input.team, input.rule].filter(
        (value) => value !== undefined,
      ).length === 1,
    "Send exactly one of draft, personal, team or rule.",
  );
export type AlertPreviewInput = z.infer<typeof alertPreviewInput>;

const scalar = z.union([z.string(), z.boolean(), z.null()]);
const group = z.object({
  by: z.record(z.string(), scalar),
  value: z.string().nullable(),
  compared: z.string().nullable(),
  change: z.number().nullable(),
  triggered: z.boolean(),
});
export const alertPreviewShape = z.object({
  rule: z.object({
    kind: z.enum(["draft", "personal", "team", "project"]),
    name: z.string().nullable(),
    label: z.string().nullable(),
    metric: z.string(),
    when: z.record(z.string(), z.unknown()),
    grain: z.enum(["day", "week", "month"]),
    severity: z.enum(["info", "warning", "critical"]),
    filters: alertFilters,
    by: z.string().nullable(),
  }),
  format: z.string().nullable(),
  /**
   * The metric is masked for the caller: no value, count or firing is told,
   * and every one of them is null.
   */
  masked: z.boolean(),
  masked_fields: z
    .array(z.object({ field: z.string(), tag: z.string() }))
    .optional(),
  /** Oldest first; the last is the latest complete period. */
  periods: z.array(
    z.object({
      start: z.iso.date(),
      end: z.iso.date(),
      /** The total, for a rule without a breakdown. */
      value: z.string().nullable(),
      /** What the change compares against, for a total change rule. */
      compared: z.string().nullable(),
      /** How many values the breakdown has in this period. */
      values: z.number().int().nullable(),
      /** How many of them are over the limit (1 or 0 for a total). */
      over: z.number().int().nullable(),
      fired: z.boolean().nullable(),
    }),
  ),
  /** The latest period's values, over the limit first, then ranked. */
  latest: z.object({
    start: z.iso.date(),
    end: z.iso.date(),
    groups: z.array(group),
    /** All values in the period; groups lists PREVIEW_GROUPS at most. */
    groups_total: z.number().int().nullable(),
    /** Items this rule would generate for one recipient, before delivery preferences. */
    notification_items: z.number().int().nonnegative().nullable(),
  }),
  /** In how many of the periods the rule would have fired. */
  fired_periods: z.number().int().nullable(),
  /** One link-free example notification for the first ranked firing group. */
  message: z.string().nullable(),
});
export type AlertPreview = z.infer<typeof alertPreviewShape>;

type Answer = Awaited<ReturnType<AlertService["evaluatePeriods"]>>[number];
type Described = AlertPreview["rule"];

/** One example item before channel and digest preferences are applied. */
export function previewMessage(
  rule: Described,
  period: { start: string },
  groups: readonly AlertGroup[],
  rowScoped: boolean,
  ui: Ui = DEFAULT_UI,
  baseUrl?: URL,
): string | null {
  const entry = groups.find((group) => group.triggered);
  if (!entry) return null;
  const title = rule.label ?? rule.name ?? rule.metric;
  const storedLink = `/catalog/metrics/${rule.metric.replace(".", "/")}`;
  // The delivery review measures the stored fields, including jsonb's spaces
  // between keys and values, before releasing one item's details.
  const groupText = `{${Object.entries(entry.by)
    .map(
      ([field, value]) => `${JSON.stringify(field)}: ${JSON.stringify(value)}`,
    )
    .join(", ")}}`;
  const detailBytes = Buffer.byteLength(
    title +
      rule.metric +
      storedLink +
      groupText +
      (entry.value ?? "") +
      (entry.change === null ? "" : String(entry.change)),
  );
  const message = [
    `${title} (${rule.severity})`,
    `${rule.metric} | ${period.start}`,
    `Value: ${entry.value ?? "None"}`,
    `Change: ${entry.change === null ? "None" : String(entry.change)}`,
    `Group: ${groupText}`,
  ].join("\n");
  if (rowScoped || detailBytes > 2000 || Buffer.byteLength(message) > 2000) {
    const [dataset, name] = rule.metric.split(".");
    const link =
      dataset && name ? linkTo(ui, "metric", { dataset, name }) : null;
    if (!link) return "The details are not included in this message.";
    if (
      link.startsWith("/") ||
      (baseUrl && link.startsWith(`${baseUrl.href.replace(/\/$/u, "")}/`))
    )
      return "open Metrics Book to see it";
    return "The details are not included in this message; open the link to see them.";
  }
  return message;
}

/** Shapes a rule's evaluated periods into a preview. Pure. */
export function previewOf(
  rule: Described,
  answers: readonly Answer[],
  ui: Ui = DEFAULT_UI,
  baseUrl?: URL,
): AlertPreview {
  const latest = answers.at(-1);
  if (latest === undefined) throw notFound("not_found");
  const masked = (latest.masked_fields ?? [])
    .concat(answers.flatMap((answer) => answer.masked_fields ?? []))
    .some((entry) => entry.field === rule.metric);
  const total = rule.by === null;
  const groups = rankGroups(latest.when, latest.groups, latest.expected);
  const periods = answers.map((answer) => {
    const over = answer.groups.filter((entry) => entry.triggered).length;
    return {
      start: answer.period.start,
      end: answer.period.end,
      value: masked || !total ? null : (answer.groups[0]?.value ?? null),
      compared: masked || !total ? null : (answer.groups[0]?.compared ?? null),
      values: masked ? null : answer.groups.length,
      over: masked ? null : over,
      fired: masked ? null : over > 0,
    };
  });
  const latestOver = periods.at(-1)?.over ?? null;
  const fields = new Map(
    answers
      .flatMap((answer) => answer.masked_fields ?? [])
      .map(({ field, tag }) => [`${field}\u0000${tag}`, { field, tag }]),
  );
  return alertPreviewShape.parse({
    rule,
    format: latest.format,
    masked,
    ...(fields.size > 0 && { masked_fields: [...fields.values()] }),
    periods,
    latest: {
      start: latest.period.start,
      end: latest.period.end,
      groups: masked ? [] : groups.slice(0, PREVIEW_GROUPS),
      groups_total: masked ? null : groups.length,
      notification_items:
        latestOver === null
          ? null
          : latest.rowScoped
            ? Math.min(1, latestOver)
            : latestOver,
    },
    fired_periods: masked
      ? null
      : periods.filter((period) => period.fired === true).length,
    message: masked
      ? null
      : previewMessage(
          rule,
          latest.period,
          groups,
          latest.rowScoped,
          ui,
          baseUrl,
        ),
  });
}

/**
 * Preview and trend of an alert rule (spec 2026-12-16, step 3): its last
 * periods as the caller, through the alert service's own evaluation, so the
 * condition, filters, breakdown, source check, row rules, masking, Cerbos
 * decisions and audit are the alert check's. A draft is admitted on the
 * surface that makes a personal rule (requireOwnAlertAccount: the browser, the
 * CLI, or MCP with alerts:write); a saved rule through the list its owner or
 * team member reads it from, so a withheld team rule stays withheld. A field
 * masked for the caller refuses the rule like a hidden metric. The preview's
 * cost is reserved before any of that: a draft's and a project rule's exact
 * cost, a saved rule's most, so a refused or hidden preview does no catalog,
 * list or Cerbos work it has not paid for. The whole request is recorded once
 * in audit_event as `alert_preview`, besides each period's own `alert_rule`
 * read.
 */
export function createAlertPreview(deps: {
  alerts: Pick<
    AlertService,
    "evaluatePeriods" | "projectRule" | "authorizeSource" | "periodAt"
  >;
  personal: Pick<ReturnType<typeof createPersonalAlerts>, "list">;
  teams?: Pick<TeamAlerts, "list">;
  catalog: Pick<CatalogService, "getMetric">;
  fields: AlertFieldDeps;
  ui: Ui;
  baseUrl: URL;
  audit: AuditLog;
  authorizer?: Authorizer;
  /**
   * Reserves a preview's whole cost in the caller's alert_preview bucket and
   * returns the query its periods read through (openReservedRead, wired in
   * main.ts), or refuses with 429 before anything is read. Without it each
   * query pays the caller's query bucket, as GET /alerts does.
   */
  reserve?: (
    principal: Principal,
    cost: { tokens: number; field: string; rule: string; suggestion: string },
  ) => Promise<NonNullable<AlertRead["query"]>>;
}) {
  const hidden = () => notFound("not_found");
  const ruleOf = (
    name: string,
    described: Pick<Described, "metric" | "when" | "grain" | "severity"> & {
      filters: readonly AlertFilter[];
      by: string | null;
    },
  ): EvaluatedAlertRule => {
    const [dataset, metric] = described.metric.split(".");
    if (!dataset || !metric) throw hidden();
    return {
      name,
      metric: { dataset, metric },
      when: described.when as EvaluatedAlertRule["when"],
      grain: described.grain,
      severity: described.severity,
      notify: [],
      ...(described.filters.length > 0 && { filters: described.filters }),
      ...(described.by && { by: [described.by], skip_empty: true }),
    };
  };
  function person(principal: Principal) {
    if (
      principal.kind !== "person" ||
      principal.impersonation ||
      principal.page_export
    )
      throw new ServiceError(
        403,
        "forbidden",
        "Use your own sign-in to preview this alert.",
        undefined,
        {
          field: "principal",
          value: principal.kind,
          rule: "a draft, personal or team alert is previewed by a person signed in as themselves",
          suggestion: "Sign in with mb login or the browser, then retry.",
        },
      );
  }
  /** Refuses a rule whose filter or breakdown field is masked for the caller. */
  async function unmasked(principal: Principal, fields: readonly string[]) {
    if ((await maskedAlertFields(deps.fields, principal, fields)).size > 0)
      throw hidden();
  }
  async function metricDefinition(principal: Principal, metric: string) {
    const definition = await deps.catalog
      .getMetric(principal, { name: metric })
      .catch((error: unknown) => {
        throw error instanceof ServiceError && error.status === 404
          ? hidden()
          : error;
      });
    if (definition.id !== `metric:${metric}`) throw hidden();
    return definition;
  }

  async function savedFields(
    principal: Principal,
    metric: string,
    fields: string[],
  ) {
    if (fields.length === 0) return;
    const definition = await metricDefinition(principal, metric);
    if (fields.some((field) => !definition.split_by?.includes(field)))
      throw hidden();
    await unmasked(principal, fields);
  }
  async function admit(
    principal: Principal,
    requestId: string,
    input: AlertPreviewInput,
  ): Promise<{ rule: string | EvaluatedAlertRule; described: Described }> {
    if (input.draft) {
      const asked = input.draft;
      const filters = asked.filters ?? [];
      const by = asked.by ?? null;
      const described: Described = {
        kind: "draft",
        name: null,
        label: asked.label ?? null,
        metric: asked.metric,
        when: asked.when,
        grain: asked.grain,
        severity: asked.severity,
        filters,
        by,
      };
      const rule = ruleOf("alert_preview_draft", described);
      if (!(await deps.alerts.authorizeSource(principal, rule))) throw hidden();
      const definition = await metricDefinition(principal, asked.metric);
      if (!definition.values?.date)
        throw new ServiceError(
          409,
          "values_unavailable",
          "This metric needs a calendar date before it can be monitored.",
          undefined,
          {
            field: "draft.metric",
            value: asked.metric,
            rule: "an alert's metric has a calendar date",
            suggestion: "Choose a metric that has a date in its Values block.",
          },
        );
      // Every filter and breakdown field needs query rights, unmasked.
      // A masked field is hidden as the metric is, by the one refusal.
      await checkAlertFields(
        deps.fields,
        principal,
        definition,
        filters,
        by,
      ).catch((error: unknown) => {
        throw error instanceof ServiceError && error.status === 404
          ? hidden()
          : error;
      });
      return { rule, described };
    }
    if (input.personal) {
      person(principal);
      const found = (
        await deps.personal.list(principal, requestId)
      ).alerts.find((alert) => alert.id === input.personal);
      if (!found) throw hidden();
      await savedFields(principal, found.metric, [
        ...found.filters.map(({ field }) => field),
        ...(found.by ? [found.by] : []),
      ]);
      const described: Described = {
        kind: "personal",
        name: found.name,
        label: found.label,
        metric: found.metric,
        when: found.when,
        grain: found.grain,
        severity: found.severity,
        filters: found.filters,
        by: found.by,
      };
      return { rule: ruleOf(found.name, described), described };
    }
    if (input.team) {
      person(principal);
      if (!deps.teams) throw hidden();
      const found = (
        await deps.teams.list(principal, requestId)
      ).team_alerts.find((alert) => alert.id === input.team);
      // A withheld team rule stays withheld: it is not there.
      if (
        !found ||
        found.withheld ||
        found.metric === null ||
        found.when === null
      )
        throw hidden();
      const filters = found.filters ?? [];
      const by = found.by ?? null;
      await savedFields(principal, found.metric, [
        ...filters.map(({ field }) => field),
        ...(by ? [by] : []),
      ]);
      const described: Described = {
        kind: "team",
        name: found.name,
        label: found.label,
        metric: found.metric,
        when: found.when,
        grain: found.grain,
        severity: found.severity,
        filters,
        by,
      };
      return { rule: ruleOf(found.name, described), described };
    }
    const name = input.rule ?? "";
    const declared = deps.alerts.projectRule(name);
    if (!declared) throw hidden();
    await unmasked(principal, declared.by ?? []);
    return {
      rule: name,
      described: {
        kind: "project",
        name,
        label: null,
        metric: `${declared.metric.dataset}.${declared.metric.metric}`,
        when: declared.when,
        grain: declared.grain,
        severity: declared.severity,
        filters: [],
        // A project rule may break down by several; the screen draws the first.
        by: declared.by?.join(", ") || null,
      },
    };
  }
  /**
   * What a preview costs before it is admitted, from what needs no read: a
   * draft's own condition, and for a named rule the most a rule of that many
   * periods can cost, whether it exists or not, so neither the reservation
   * nor its refusal tells a caller which rules there are or what they check.
   * The caller's own surface is checked first, so a credential that may not
   * preview spends nothing.
   */
  const costBeforeAdmission = (
    principal: Principal,
    input: AlertPreviewInput,
  ): number => {
    if (input.draft) {
      person(principal);
      requireOwnAlertAccount(principal, true);
      return previewCost(input.draft.when, input.periods);
    }
    if (input.personal || input.team) person(principal);
    return previewCost({ change: "" }, input.periods);
  };
  /**
   * The moment a preview reads as of, so its latest period is the one asked
   * for: the end of the period that starts on `period`. Refused unless
   * `period` is the first day of a period on the rule's grain that is
   * already complete, no older than FIRST_PERIOD.
   */
  const readAsOf = (grain: Described["grain"], period: string): Date => {
    const latest = deps.alerts.periodAt(grain);
    const refuse = (rule: string, suggested: string) =>
      new ServiceError(
        400,
        "alerts.invalid_period",
        "Name the first day of a complete period of this alert.",
        undefined,
        {
          field: "period",
          value: period,
          rule,
          suggestion: `Use ${suggested}.`,
        },
      );
    // Both are bounded before any date arithmetic reads them.
    if (period < FIRST_PERIOD)
      throw refuse(
        `a preview reads periods from ${FIRST_PERIOD}`,
        latest.start,
      );
    if (period > latest.start)
      throw refuse("a preview reads periods that are complete", latest.start);
    const start = new Date(`${period}T00:00:00Z`);
    const end =
      grain === "month"
        ? new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
        : new Date(start.getTime() + (grain === "week" ? 7 : 1) * 86_400_000);
    const found = deps.alerts.periodAt(grain, end);
    if (found.start !== period)
      throw refuse(
        `a period starts on the first day of a ${grain}`,
        found.start < FIRST_PERIOD ? latest.start : found.start,
      );
    return end;
  };
  /**
   * The same, after the rule's source is decided for the caller: the period's
   * refusal names the rule's grain, so a rule they may not read answers as a
   * missing one, whatever period it is asked for.
   */
  const asOfFor = async (
    principal: Principal,
    rule: string | EvaluatedAlertRule,
    grain: Described["grain"],
    period: string,
  ): Promise<Date> => {
    const source =
      typeof rule === "string" ? deps.alerts.projectRule(rule) : rule;
    if (!source || !(await deps.alerts.authorizeSource(principal, source)))
      throw hidden();
    return readAsOf(grain, period);
  };
  const subject = (input: AlertPreviewInput): string => {
    if (input.draft) return `draft:${input.draft.metric}`;
    const named = input.personal ?? input.team ?? input.rule ?? "";
    return /^[a-z0-9][a-z0-9_-]{0,127}$/u.test(named)
      ? named
      : invalidName(named);
  };
  return {
    preview(
      principal: Principal,
      requestId: string,
      input: AlertPreviewInput,
      responseSignal?: AbortSignal,
    ): Promise<AlertPreview> {
      return auditedRead(
        deps.audit,
        "alert_preview",
        principal,
        subject(input),
        async () => {
          const query = await deps.reserve?.(principal, {
            tokens: costBeforeAdmission(principal, input),
            field: "periods",
            rule: "a preview reserves its whole cost before it reads, one query a period and two for a change rule (a saved rule reserves two), from a browser session's alert preview allowance or any other caller's query allowance",
            suggestion: "Retry after the time given, or preview fewer periods.",
          });
          const { rule, described } = await admit(principal, requestId, input);
          const asOf =
            input.period === undefined
              ? undefined
              : await asOfFor(principal, rule, described.grain, input.period);
          const answers = await deps.alerts.evaluatePeriods(
            principal,
            rule,
            input.periods,
            responseSignal,
            asOf,
            { requestId, ...(query !== undefined && { query }) },
          );
          if (answers.length === 0) throw hidden();
          const answer = previewOf(described, answers, deps.ui, deps.baseUrl);
          return {
            answer,
            rows: answers.length,
            metrics: [described.metric],
          };
        },
        requestId,
      );
    },
  };
}
export type AlertPreviewService = ReturnType<typeof createAlertPreview>;
