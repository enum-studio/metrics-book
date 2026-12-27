import { linkTo } from "./links.js";
import { randomUUID } from "node:crypto";
import type { ValuesAnswer } from "@metrics-book/charts";
import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { catalogUi, type PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { appOfClient } from "../auth/client-ids.js";
import { notificationShape, type createNotifications } from "./alert-checks.js";
import type { createAlertService } from "./alerts.js";
import { auditedRead } from "./audited-read.js";
import type { CatalogService } from "./catalog.js";
import type { createMetricValuesService } from "./metric-values.js";
import { metricComparison, pageMentionsMetric } from "./my-metrics-data.js";
import type { createPageService } from "./pages.js";
import type { RecordAnswer, RecordService } from "./records.js";
import { type DatasetCatalog, ServiceError } from "./query.js";
import { visibleDatasets } from "./visibility.js";

import {
  myMetricsInput,
  myMetricsBytes,
  MY_METRICS_MAX_BYTES,
} from "./my-metrics-input.js";
export { myMetricsInput } from "./my-metrics-input.js";

const ALERT_RULE_LIMIT = 5;
export const myMetricsAnswer = z.object({
  next_cursor: z.string().nullable(),
  alerts_truncated: z.boolean(),
  metrics: z.array(
    z.object({
      metric: z.string(),
      label: z.string().nullable(),
      owned: z.boolean(),
      period: z.string().nullable(),
      compare: z.string().nullable(),
      value: z.string().nullable(),
      value_reason: z.string().nullable(),
      change: z.number().nullable(),
      direction: z.enum(["better", "worse", "flat"]).nullable(),
      alerts: z.array(notificationShape),
      follow_ups: z.array(z.json()),
      follow_ups_truncated: z.number().int().nonnegative(),
      annotations: z.array(z.json()),
      annotations_truncated: z.number().int().nonnegative(),
      documentation: z.object({
        definition: z.string().nullable(),
        when_it_moves: z.string().nullable(),
        moves_with: z.array(z.string()),
        watch_out: z.string().nullable(),
      }),
      pages: z.array(z.string()),
    }),
  ),
});

// Hidden records and pages contribute nothing, just like missing ones. Other failures refuse the check-in.
async function visibleRead<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ServiceError && error.status === 404) return null;
    throw error;
  }
}

function alertKey(
  rule: string,
  metric: string,
  period: string,
  group: Record<string, string | boolean | null>,
) {
  return JSON.stringify([
    rule,
    metric,
    period,
    Object.entries(group).sort(([left], [right]) => left.localeCompare(right)),
  ]);
}

export function createMyMetrics(deps: {
  pool: Pick<Pool, "query">;
  authorizer: Authorizer;
  datasets: DatasetCatalog;
  audit: AuditLog;
  catalog: CatalogService;
  values: ReturnType<typeof createMetricValuesService>;
  notifications: ReturnType<typeof createNotifications>;
  alerts: Pick<
    ReturnType<typeof createAlertService>,
    "currentWindows" | "evaluate"
  >;
  records: RecordService;
  pages: PageCatalog;
  pageService: ReturnType<typeof createPageService>;
  now?: () => Date;
}) {
  return async function myMetrics(
    principal: Principal,
    input: {
      compare?: "last_year" | "previous_period" | "none";
      limit?: number;
      cursor?: string;
    } = {},
    requestId: string = randomUUID(),
  ) {
    return auditedRead(
      deps.audit,
      "my_metrics",
      principal,
      principal.id,
      async () => {
        // A person's follows and alerts are their own sign-in's: a declared
        // app's token reads neither (the custom frontend guide says so).
        if (
          principal.kind !== "person" ||
          (principal.client_id !== null &&
            appOfClient(principal.client_id) !== null)
        )
          throw new ServiceError(
            403,
            "forbidden",
            "Use your own person sign-in to read your metrics.",
          );
        const { compare, limit, cursor } = myMetricsInput.parse(input);
        const offset = Number(cursor ?? "0");
        const datasets = await visibleDatasets(
          deps.authorizer,
          deps.datasets,
          principal,
          "query",
        );
        const { rows } = await deps.pool.query<{
          metric: string;
          owned: boolean;
        }>(
          `select substr(n.id,8) as metric,
        exists(select from metric_owner o join "user" u on public.access_fold(u.email)=o.email where o.metric_key=substr(n.id,8) and u.id=$1) as owned
        from catalog_node n where n.kind='metric' and n.dataset=any($2::text[]) and n.datasets <@ $2::text[]
        and not (n.attrs @> '{"hidden":true}'::jsonb)
        and (exists(select from metric_owner o join "user" u on public.access_fold(u.email)=o.email where o.metric_key=substr(n.id,8) and u.id=$1)
        or exists(select from metric_follower f where f.metric_key=substr(n.id,8) and f.user_id=$1))
        order by owned desc,n.id limit $3 offset $4`,
          [principal.id, datasets, limit + 1, offset],
        );
        const metrics: z.infer<typeof myMetricsAnswer>["metrics"] = [];
        const selected = rows.slice(0, limit);
        const next_cursor = rows.length > limit ? String(offset + limit) : null;
        if (selected.length === 0)
          return {
            answer: { metrics, next_cursor, alerts_truncated: false },
            rows: 0,
          };
        const today = deps.now?.() ?? new Date();
        const names = selected.map((row) => row.metric);
        const windows = deps.alerts.currentWindows(names, today);
        const inbox =
          windows.length === 0
            ? null
            : await deps.notifications.list(
                principal,
                false,
                undefined,
                requestId,
                names,
                windows,
              );
        const notices = (inbox?.notifications ?? []).flatMap((notice) =>
          notice.kind === "alert" && !notice.withheld ? [notice] : [],
        );
        const ruleNames = [...new Set(notices.map((notice) => notice.rule))];
        let alertsTruncated =
          Boolean(inbox?.next_cursor) || ruleNames.length > ALERT_RULE_LIMIT;
        const active = new Map<
          string,
          { value: string | null; change: string | null }
        >();
        if (ruleNames.length) {
          try {
            const evaluations = await deps.alerts.evaluate(
              principal,
              ruleNames.slice(0, ALERT_RULE_LIMIT),
              today,
            );
            for (const answer of evaluations) {
              const metric = `${answer.metric.dataset}.${answer.metric.metric}`;
              for (const group of answer.groups) {
                if (group.triggered)
                  active.set(
                    alertKey(
                      answer.rule,
                      metric,
                      answer.period.start,
                      group.by,
                    ),
                    {
                      value: group.value,
                      change:
                        group.change === null ? null : String(group.change),
                    },
                  );
              }
            }
          } catch (error) {
            if (!(error instanceof ServiceError) || error.status !== 429)
              throw error;
            alertsTruncated = true;
          }
        }
        const open = notices.flatMap((notice) => {
          const current = active.get(
            alertKey(notice.rule, notice.metric, notice.period, notice.group),
          );
          return current === undefined ? [] : [{ ...notice, ...current }];
        });
        const compareDefault = deps.pages.shell.filters.find(
          (filter) => filter.kind === "compare",
        )?.default;
        const comparison = metricComparison(compare, compareDefault);
        const pageAnswers = await deps.pageService.linkPages(
          principal,
          requestId,
        );
        let rateLimited = false;
        for (const row of selected) {
          const metric = await visibleRead(() =>
            deps.catalog.getMetric(principal, { name: row.metric }),
          );
          if (metric === null || metric.dataset === null) continue;
          let values: ValuesAnswer | null = null;
          let valueReason: string | null = rateLimited ? "rate_limited" : null;
          if (!rateLimited) {
            try {
              values = await deps.values.read(
                principal,
                row.metric,
                { compare: comparison, breakdown: "none" },
                undefined,
                requestId,
              );
            } catch (error) {
              if (!(error instanceof ServiceError)) throw error;
              if (error.status === 404 || error.status === 403) continue;
              valueReason = error.code;
              rateLimited = error.status === 429;
            }
          }
          const followUps: RecordAnswer[] = [];
          const annotations: RecordAnswer[] = [];
          let followUpsTotal = 0;
          let annotationsTotal = 0;
          const followUpTypes = new Set(
            deps.pages.alert_rules
              .filter(
                (rule) =>
                  rule.metric.dataset === metric.dataset &&
                  rule.metric.metric === metric.name,
              )
              .flatMap((rule) =>
                rule.follow_up ? [rule.follow_up.records] : [],
              ),
          );
          // Open follow-ups whenever they began.
          for (const type of deps.pages.record_types) {
            if (type.attach === undefined || !followUpTypes.has(type.name))
              continue;
            const answer = await visibleRead(() =>
              deps.records.listByAttachment(
                principal,
                type.name,
                {
                  metric: metric.name,
                  from: "0001-01-01",
                  to: "9999-12-31",
                  limit: 10,
                  status: "open",
                },
                requestId,
              ),
            );
            if (answer === null) continue;
            followUpsTotal += answer.records.length + (answer.truncated ?? 0);
            followUps.push(
              ...answer.records.slice(0, Math.max(0, 10 - followUps.length)),
            );
          }
          // Notes as get_metric and the values answer read them: on the
          // answered window, or the newest when the values could not be read.
          const notes = await deps.records.metricNotes(
            principal,
            metric.name,
            {
              from: values?.from ?? "0001-01-01",
              to: values?.to ?? "9999-12-31",
            },
            requestId,
          );
          annotations.push(...notes.annotations);
          annotationsTotal +=
            notes.annotations.length + notes.annotations_truncated;
          metrics.push({
            metric: row.metric,
            label: metric.label,
            owned: row.owned,
            period: values?.period ?? metric.values?.period ?? null,
            compare:
              values?.compare ?? comparison ?? metric.values?.compare ?? null,
            value: values?.headline.value ?? null,
            value_reason: valueReason,
            change: values?.headline.change ?? null,
            direction: values?.headline.verdict ?? null,
            alerts: open.filter((notice) => notice.metric === row.metric),
            follow_ups: followUps,
            follow_ups_truncated: followUpsTotal - followUps.length,
            annotations,
            annotations_truncated: annotationsTotal - annotations.length,
            documentation: {
              definition: metric.documentation?.Definition ?? metric.definition,
              when_it_moves: metric.documentation?.["When it moves"] ?? null,
              moves_with: (metric.moves_with ?? []).map(
                (move) => `${move.dataset}.${move.metric}`,
              ),
              watch_out: metric.documentation?.["Watch out"] ?? null,
            },
            pages: pageAnswers
              .filter((page) =>
                pageMentionsMetric(
                  page.sections,
                  {
                    dataset: metric.dataset ?? "",
                    name: metric.name,
                    tags: metric.tags,
                  },
                  deps.pages.alert_rules,
                ),
              )
              .flatMap((page) => {
                const link = linkTo(catalogUi(deps.pages), "page", {
                  path: page.path,
                });
                return link === null ? [] : [link];
              }),
          });
          const bytes = myMetricsBytes({
            metrics,
            next_cursor,
            alerts_truncated: alertsTruncated,
          });
          if (bytes > MY_METRICS_MAX_BYTES)
            throw new ServiceError(
              400,
              "answer_too_large",
              "The personal metric check-in exceeds its byte limit.",
              undefined,
              {
                field: "answer_bytes",
                value: bytes,
                rule: `MCP check-ins, including both answer copies, are at most ${String(MY_METRICS_MAX_BYTES)} bytes.`,
                suggestion:
                  "Lower limit, or use get_metric and list_records for individual details.",
              },
            );
        }
        return {
          answer: {
            metrics,
            next_cursor,
            alerts_truncated: alertsTruncated,
          },
          rows: metrics.length,
        };
      },
      requestId,
    );
  };
}
export type MyMetrics = ReturnType<typeof createMyMetrics>;
