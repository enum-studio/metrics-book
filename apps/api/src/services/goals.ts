import { randomUUID } from "node:crypto";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { CatalogService } from "./catalog.js";
import type { MetricAnswer } from "./catalog-shapes.js";
import { auditedRead } from "./audited-read.js";
import {
  flattenGoals,
  goalRows,
  allSettledOrFirstFailure,
  goalLookups,
  goalPeriod,
  lastYear,
  planKey,
  visibleGoalTree,
} from "./goals-data.js";
import {
  goalsInput,
  type GoalNode,
  type GoalsAnswer,
  type GoalsInput,
  type PlanNode,
} from "./goals-shapes.js";
import { valueName } from "@metrics-book/charts";
import { lastCompleteDay } from "@metrics-book/charts/page-filters";
import { clockDays, type DataDaysReader } from "./clock-days.js";
import { readableValueNames } from "./value-names.js";
import { orderGoals, planOrder, type GoalOrder } from "./goals-order.js";
import { addDays, numeric } from "./metric-values-data.js";
import {
  type DatasetCatalog,
  type QueryService,
  openPrepaidRead,
  payPrepaidBatch,
  ServiceError,
} from "./query.js";
import { unstoredQuery } from "./query-unstored.js";
import type { RateLimiter } from "./rate-limit.js";
import type { QueryResult } from "../semantic/types.js";
import { anonymousLanes } from "../http/anonymous-limits.js";
import { csvLine, type ResultColumn } from "./query-results-store.js";
import type { RecordService } from "./records.js";
import type { createMetricOwnerReader } from "./metric-owners.js";
import { visibleDatasets } from "./visibility.js";
import { answerApart } from "./apart-answer.js";
import { metricsTogether } from "./shared-lists.js";

export { goalsAnswer, goalsInput } from "./goals-shapes.js";
const MAX_ROWS = 1000;
/**
 * Most queries one goals read runs. A batch takes one query and one more when
 * its data ends before the assumed so-far window, a split group one. With row
 * rules a batch takes one freshness and up to six window queries, each window
 * read once (at most 7), a split group six, so the largest plan in the spec
 * stays near 80; 120 leaves headroom and keeps one read's load on anfra
 * bounded.
 */
export const MAX_GOAL_QUERIES = 120;
/** The numbers of a goal whose batch is withheld: none, and no status. */
const WITHHELD = {
  so_far: null,
  target_to_date: null,
  full_target: null,
  pace: null,
  gap: null,
  landing: null,
  last_year: null,
  status: null,
} as const;
type Metric = MetricAnswer & {
  dataset: string;
  values: NonNullable<MetricAnswer["values"]> & { date: string };
};
type Window = { start: string; end: string };
type QueryRows = Map<string, Map<string, string | null>>;
type QueryGroup = {
  /** The batch's key; a row-proof refusal of any of its reads withholds the whole batch. */
  key: string;
  dataset: string;
  date: string;
  /** The fact's own date, which the freshness probe reads; the window filters use `date`. */
  freshness: string;
  metrics: Set<string>;
  plans: Set<string>;
};
/** The date the freshness probe reads, as metric values does: the fact's own date when set. */
const freshnessOf = (values: {
  date: string;
  freshness_date?: string | null;
}) => values.freshness_date ?? values.date;
/** A batch shares one freshness probe, so metrics with another freshness field never share it. */
const batchKey = (metric: Metric) =>
  `${metric.dataset}:${metric.values.date}${
    freshnessOf(metric.values) === metric.values.date
      ? ""
      : `|${freshnessOf(metric.values)}`
  }`;
const fieldOf = (key: string) => key.slice(key.indexOf(".") + 1);
/**
 * The query service's refusal of a compiled plan that cannot prove every row
 * restriction (semantic/row-plan.ts). Only this refusal withholds a batch;
 * every other error fails the read.
 */
const rowProofRefusal = (error: unknown) =>
  error instanceof ServiceError &&
  error.status === 403 &&
  error.code === "forbidden";

const BINDING_CONFLICT = "records.split_binding_conflict" as const;
const COUNTS_TWO_WAYS = "measure_counts_two_ways" as const;
/** A query refused for what anfra would answer wrong in it (shared-lists.ts). */
const isCountedApart = (error: unknown) =>
  error instanceof ServiceError &&
  (error.code === COUNTS_TWO_WAYS || error.code === "measures_not_together");
/** The records service's refusal of a split key that two catalog nodes bind to different fields. */
const bindingConflict = (error: unknown) =>
  error instanceof ServiceError &&
  error.status === 409 &&
  error.code === BINDING_CONFLICT;

export function createGoalsService(deps: {
  pages: PageCatalog;
  catalog: Pick<CatalogService, "getMetric" | "forPrincipal">;
  datasets: DatasetCatalog;
  authorizer: Authorizer;
  audit: AuditLog;
  queries: Pick<
    QueryService,
    "queryDataset" | "queryPageDataset" | "measureGroups"
  >;
  limiter: RateLimiter;
  records: Pick<RecordService, "listByAttachment">;
  owners?: Pick<ReturnType<typeof createMetricOwnerReader>, "ownerOf">;
  now?: () => Date;
  /** The days every number ends on. Without it, those of the clock in UTC. */
  days?: DataDaysReader;
  /** Overrides MAX_GOAL_QUERIES; for tests that prove the cap. */
  maxQueries?: number;
}) {
  return async function getGoals(
    principal: Principal,
    raw: GoalsInput = {},
    requestId: string = randomUUID(),
    responseSignal?: AbortSignal,
  ): Promise<GoalsAnswer> {
    return auditedRead(
      deps.audit,
      "goals",
      principal,
      "goals",
      async () => {
        // A person, or the public demo's anonymous viewer under its own roles. A service
        // account is refused, and so is a page export renderer: a person credential
        // bound to one page, which goals are not on.
        if (
          (principal.kind !== "person" && principal.kind !== "anonymous") ||
          principal.page_export !== undefined
        )
          throw new ServiceError(
            403,
            "forbidden",
            "Use a person sign-in to read goals.",
          );
        // The opening token covers the first dataset batch; each further batch draws one more, and queries per read are capped.
        const prepaid = await openPrepaidRead(deps.limiter, principal);
        const input = goalsInput.parse(raw);
        if (input.direction !== undefined && input.sort === undefined)
          throw new ServiceError(
            400,
            "goals.direction_without_sort",
            "A direction reverses a sort and has nothing to reverse alone.",
            undefined,
            {
              field: "direction",
              value: input.direction,
              rule: "Send direction only with sort.",
              suggestion:
                "Add sort (name, so_far, target, progress or landing), or leave direction out.",
            },
          );
        const days = deps.days ?? clockDays(deps.now);
        const now = new Date(days.today());
        const year =
          input.year ??
          (input.period
            ? Number(input.period.slice(0, 4))
            : now.getUTCFullYear());
        const period = goalPeriod(input.period, year, now);
        const plans = (deps.pages.goals ?? []).filter(
          (plan) => plan.year === year,
        );
        const yours = plans
          .filter(
            (plan) => plan.team !== null && principal.roles.includes(plan.team),
          )
          .sort((a, b) => (a.team ?? "").localeCompare(b.team ?? "", "en"));
        const selected = input.plan ?? yours[0]?.team ?? "company";
        const plan = plans.find(
          (plan) => (plan.team ?? "company") === selected,
        );
        if (!plan) {
          const years = [
            ...new Set((deps.pages.goals ?? []).map((plan) => plan.year)),
          ].sort();
          throw new ServiceError(
            404,
            "goals.plan_unavailable",
            "No goal plan is available for that year and plan.",
            undefined,
            {
              field: plans.length ? "plan" : "year",
              value: plans.length ? selected : year,
              rule: "Choose a deployed goal plan.",
              suggestion: plans.length
                ? `Choose one of these plans: ${plans
                    .map((plan) => plan.team ?? "company")
                    .sort()
                    .join(", ")}.`
                : years.length
                  ? `Choose a plan in one of these years: ${years.join(", ")}.`
                  : "Add goals/<year>.yml and deploy the project.",
            },
          );
        }
        const queryable = new Set(
          await visibleDatasets(
            deps.authorizer,
            deps.datasets,
            principal,
            "query",
          ),
        );
        const catalog = deps.catalog.forPrincipal(principal);
        const rules = plan.status;
        const metrics = new Map<string, Metric>();
        // One lookup per metric, each with its own decision and audit, a few
        // at a time (goalLookups); a later ask of the same key waits on it.
        const lookups = goalLookups(lookUp);
        function visible(key: string, optional = false): Promise<boolean> {
          return lookups(key).then((seen) => {
            const refusal = unusable.get(key);
            if (!seen && !optional && refusal !== undefined) throw refusal;
            return seen;
          });
        }
        // A metric without a date refuses the read only where it is required.
        const unusable = new Map<string, ServiceError>();
        async function lookUp(key: string): Promise<boolean> {
          if (!queryable.has(key.split(".")[0] ?? "")) return false;
          let metric: MetricAnswer;
          try {
            metric = await catalog.getMetric(principal, { name: key });
          } catch (error) {
            if (error instanceof ServiceError && error.status === 404)
              return false;
            throw error;
          }
          if (metric.masked) return false;
          if (
            metric.dataset === null ||
            metric.values == null ||
            metric.values.date === null
          ) {
            unusable.set(
              key,
              new ServiceError(
                409,
                "values_unavailable",
                "A goal metric needs a date to serve its values.",
                undefined,
                {
                  field: "values.date",
                  rule: "Every goal metric has resolved date metadata.",
                  suggestion:
                    "Set the dataset date in semantic/metric_values.yml and deploy.",
                },
              ),
            );
            return false;
          }
          metrics.set(key, {
            ...metric,
            dataset: metric.dataset,
            values: { ...metric.values, date: metric.values.date },
          });
          return true;
        }
        const all = flattenGoals([plan.tree, ...plan.guardrails]);
        // Switch roots follow the same visibility rule; plan names grant no data permission.
        // A budget goal's plan is looked up only once its own metric is
        // readable, so a hidden goal costs no plan decision or audit row.
        await allSettledOrFirstFailure([
          ...all.map((node) =>
            visible(node.metric).then((seen) =>
              seen && node.target.kind === "budget"
                ? visible(planKey(node.metric), true)
                : false,
            ),
          ),
          ...plans.map((other) => visible(other.root, true)),
        ]);
        const readable = new Set(
          all
            .filter((node) => metrics.has(node.metric))
            .map((node) => node.metric),
        );
        const tree = visibleGoalTree([plan.tree], readable);
        const guardrails = visibleGoalTree(plan.guardrails, readable);
        const nodes = flattenGoals([...tree, ...guardrails]);
        const groups = new Map<string, QueryGroup & { maturity: number }>();
        for (const node of nodes) {
          const metric = metrics.get(node.metric);
          if (!metric) throw new Error("Visible goal metadata missing");
          const key = batchKey(metric);
          const group = groups.get(key) ?? {
            key,
            dataset: metric.dataset,
            date: metric.values.date,
            freshness: freshnessOf(metric.values),
            metrics: new Set<string>(),
            plans: new Set<string>(),
            maturity: 0,
          };
          group.metrics.add(node.metric);
          group.maturity = Math.max(
            group.maturity,
            metric.values.matures_after_days,
          );
          if (
            node.target.kind === "budget" &&
            metrics.has(planKey(node.metric))
          )
            group.plans.add(planKey(node.metric));
          groups.set(key, group);
        }
        const maxQueries = deps.maxQueries ?? MAX_GOAL_QUERIES;
        let queriesRun = 0;
        /** Refuses before the query past the cap runs, so a read is bounded whatever the plan. */
        function takeSlots(queries: number) {
          if (queriesRun + queries > maxQueries)
            throw new ServiceError(
              400,
              "goals.too_many_queries",
              "This goal read needs more queries than one read may run.",
              undefined,
              {
                field: "split",
                value: queriesRun + queries,
                rule: `A goals read runs at most ${String(maxQueries)} queries.`,
                suggestion:
                  "Omit some splits or choose a plan with fewer goals.",
              },
            );
          // Take the slot before any await: sibling goals build concurrently and
          // would all pass the check while the first payment is pending.
          queriesRun += queries;
        }
        async function query(group: QueryGroup, aql: string) {
          takeSlots(1);
          await payPrepaidBatch(prepaid, principal, group.key);
          const { dataset } = group;
          // A window or goal whose total the split does not follow is asked
          // apart, and each query more takes a slot of the read's own.
          const result = await answerApart(
            aql,
            (asked) =>
              unstoredQuery(deps.queries)(
                principal,
                { dataset, aql: asked, limit: MAX_ROWS, page_size: MAX_ROWS },
                { responseSignal, requestId, prepaid },
              ),
            takeSlots,
          );
          if (result.has_more || result.next_cursor !== null)
            throw new ServiceError(
              400,
              "answer_too_large",
              "The goal query exceeds one answer page.",
              undefined,
              {
                field: "split",
                value: MAX_ROWS,
                rule: "A goals query holds fewer than 1,000 rows.",
                suggestion:
                  "Choose a dimension with fewer values or omit the split.",
              },
            );
          return result.result;
        }
        /**
         * Runs a read's queries together: a person's all at once, the demo
         * visitor's on as many lanes as free admission slots allow. The read
         * lasts about as long as its slowest query, or its slowest lane.
         */
        const together = <T>(work: (() => Promise<T>)[]) =>
          anonymousLanes(principal, work);
        const WINDOWS = ["actual", "before", "full", "prior_full"] as const;
        type WindowName = (typeof WINDOWS)[number];
        type Windows = Record<WindowName, QueryRows>;
        /** Adds one answer's rows to `into`, reading each field from the column `columnOf` names. */
        function collect(
          into: QueryRows,
          result: QueryResult["result"],
          dimension: string | null,
          fields: string[],
          columnOf: (f: number) => string,
        ) {
          for (const row of result.records) {
            const member =
              dimension === null ? "" : row[result.fields.indexOf("member")];
            if (member === undefined)
              throw new Error("Goals split lacks member");
            if (
              member !== null &&
              typeof member !== "string" &&
              typeof member !== "number" &&
              typeof member !== "boolean"
            )
              throw new Error("Goals split member is not scalar");
            const memberKey = member === null ? "(blank)" : String(member);
            const values =
              into.get(memberKey) ?? new Map<string, string | null>();
            fields.forEach((field, f) => {
              const column = result.fields.indexOf(columnOf(f));
              if (column < 0) throw new Error("Goals query lacks measure");
              values.set(field, numeric(row[column]));
            });
            into.set(memberKey, values);
          }
        }
        /** The fact's last date from a freshness answer, null when it has no rows. */
        function throughOf(result: QueryResult["result"]): unknown {
          const index = result.fields.indexOf("through");
          if (index < 0) throw new Error("Goals freshness query lacks through");
          return result.records[0]?.[index] ?? null;
        }
        /** Fields of a batch read in the same windows: its actuals, or its plans. */
        type Part = {
          fields: string[];
          asked: Partial<Record<WindowName, Window | null>>;
        };
        const shownOf = (asked: Part["asked"]) =>
          WINDOWS.flatMap((name, w) => {
            const window = asked[name];
            return window != null && window.end >= window.start
              ? [{ name, w, window }]
              : [];
          });
        /** Whether row rules scope the batch's dataset, which keeps one query per window. */
        const ruled = (group: QueryGroup) =>
          (deps.datasets.rowRules?.(group.dataset) ?? []).length > 0;
        /**
         * A batch's parts in their windows, and the fact's last date when
         * `probe`. `rows` is null when row rules withheld the batch; `through`
         * keeps the freshness read before the refusal, if any.
         *
         * Without row rules, one query answers it all: each field as a
         * measure filtered to its window (`field | where(date >= @a, date <=
         * @b)`), beside the probe. The row-plan verifier proves only a plain
         * filtered select over one fact, so a dataset with row rules keeps
         * one query per window and part, the probe first, and stops at the
         * first refusal.
         */
        async function windowsOf(
          group: QueryGroup,
          parts: Part[],
          dimension: string | null,
          probe: boolean,
        ): Promise<{ rows: Windows | null; through: unknown }> {
          const keys = new Map(
            parts.flatMap(({ fields }) =>
              fields.map((key) => [fieldOf(key), key] as const),
            ),
          );
          // Goals that count the same thing by different joins are read apart.
          const [first = [], ...others] = await metricsTogether(
            deps.queries.measureGroups?.bind(deps.queries),
            group.dataset,
            [...keys.keys()],
            [group.date, ...(dimension === null ? [] : [dimension])],
            responseSignal,
          );
          const only = (metrics: readonly string[]) =>
            parts.map((part) => ({
              ...part,
              fields: part.fields.filter((key) =>
                metrics.includes(fieldOf(key)),
              ),
            }));
          const queue = [first, ...others];
          let read: Awaited<ReturnType<typeof windowsTogether>> | undefined;
          for (let metrics = queue.shift(); metrics; metrics = queue.shift()) {
            let more;
            try {
              more = await windowsTogether(
                group,
                only(metrics),
                dimension,
                probe && read === undefined,
              );
            } catch (error) {
              if (!isCountedApart(error)) throw error;
              // One goal no query answers right: it alone has no numbers.
              if (metrics.length === 1) {
                for (const key of keys.values())
                  if (fieldOf(key) === metrics[0])
                    uncounted.add(`${group.key}\0${key}`);
                // The freshness it would have read is still needed.
                if (queue.length === 0 && read === undefined) queue.push([]);
              } else queue.unshift(...metrics.map((metric) => [metric]));
              continue;
            }
            if (read === undefined) read = more;
            else if (more.rows === null || read.rows === null)
              read = { ...read, rows: null };
            else
              for (const name of WINDOWS)
                for (const [member, values] of more.rows[name]) {
                  const into = read.rows[name].get(member);
                  if (into)
                    for (const [key, value] of values) into.set(key, value);
                  else read.rows[name].set(member, values);
                }
            if (read.rows === null) break;
          }
          if (read === undefined) throw new Error("Goals read missing");
          return read;
        }
        /** `windowsOf` for goals that may share a query. */
        async function windowsTogether(
          group: QueryGroup,
          parts: Part[],
          dimension: string | null,
          probe: boolean,
        ): Promise<{ rows: Windows | null; through: unknown }> {
          const rows: Windows = {
            actual: new Map(),
            before: new Map(),
            full: new Map(),
            prior_full: new Map(),
          };
          // Every field once, numbered across the parts, with its own windows.
          const fields = parts.flatMap(({ fields, asked }) =>
            fields.map((key) => ({ key, shown: shownOf(asked) })),
          );
          if (!probe && fields.every(({ shown }) => shown.length === 0))
            return { rows, through: null };
          const split =
            dimension === null ? "" : `dimensions { member: ${dimension} } `;
          const refused = (error: unknown, through: unknown) => {
            if (!rowProofRefusal(error)) throw error;
            withheld.add(group.key);
            return { rows: null, through };
          };
          if (ruled(group)) {
            let through: unknown = null;
            if (probe) {
              try {
                through = throughOf(
                  await query(
                    group,
                    `explore { measures { through: max(${group.freshness}) } }`,
                  ),
                );
              } catch (error) {
                return refused(error, null);
              }
              // No data: every window is empty, and none is read.
              if (through === null) return { rows, through };
            }
            for (const [w, name] of WINDOWS.entries())
              for (const part of parts) {
                const window = shownOf(part.asked).find(
                  (shown) => shown.w === w,
                )?.window;
                if (window === undefined || part.fields.length === 0) continue;
                let result;
                try {
                  result = await query(
                    group,
                    `explore { ${split}measures { ${part.fields.map((key, f) => `m${String(f)}: ${fieldOf(key)}`).join(", ")} } filters { ${group.date} >= @${window.start}, ${group.date} <= @${window.end} } }`,
                  );
                } catch (error) {
                  return refused(error, through);
                }
                collect(
                  rows[name],
                  result,
                  dimension,
                  part.fields,
                  (f) => `m${String(f)}`,
                );
              }
            return { rows, through };
          }
          const measures = [
            ...(probe ? [`through: max(${group.freshness})`] : []),
            ...fields.flatMap(({ key, shown }, f) =>
              shown.map(
                ({ w, window }) =>
                  `w${String(w)}m${String(f)}: ${fieldOf(key)} | where(${group.date} >= @${window.start}, ${group.date} <= @${window.end})`,
              ),
            ),
          ];
          // A split also filters the whole query to the span of its windows,
          // so it groups only members with rows in one of them and stays
          // under the row cap. Each window's measure filters inside that span,
          // so no number changes; the freshness probe is never split.
          const shownWindows = fields.flatMap(({ shown }) =>
            shown.map(({ window }) => window),
          );
          const from = shownWindows.map((window) => window.start).sort()[0];
          const to = shownWindows
            .map((window) => window.end)
            .sort()
            .at(-1);
          const span =
            dimension === null ||
            probe ||
            from === undefined ||
            to === undefined
              ? ""
              : ` filters { ${group.date} >= @${from}, ${group.date} <= @${to} }`;
          let result;
          try {
            result = await query(
              group,
              `explore { ${split}measures { ${measures.join(", ")} }${span} }`,
            );
          } catch (error) {
            return refused(error, null);
          }
          for (const [w, name] of WINDOWS.entries()) {
            const inWindow = fields.flatMap(({ key, shown }, f) =>
              shown.some((window) => window.w === w) ? [{ key, f }] : [],
            );
            if (inWindow.length === 0) continue;
            collect(
              rows[name],
              result,
              dimension,
              inWindow.map(({ key }) => key),
              (index) => `w${String(w)}m${String(inWindow[index]?.f)}`,
            );
          }
          return { rows, through: probe ? throughOf(result) : null };
        }
        const dataDays = await days.read({
          datasets: queryable,
          named: [...groups.values()].flatMap(({ metrics }) => [...metrics]),
        });
        const lastFullDayOf = (group: QueryGroup) =>
          lastCompleteDay(dataDays, [...group.metrics]);
        /** The batch's last usable day: its fact's last date, at most the last complete day of its metrics (spec G2), less its maturity. */
        function endOf(
          group: QueryGroup & { maturity: number },
          rawDate: string,
        ) {
          const lastFullDay = lastFullDayOf(group);
          const dataEnd =
            rawDate.slice(0, 10) > lastFullDay
              ? lastFullDay
              : rawDate.slice(0, 10);
          const matured = addDays(dataEnd, -group.maturity);
          return matured > period.end ? period.end : matured;
        }
        /** The so-far window ends on the earliest batch's last usable day. */
        function soFarOf(ends: string[]) {
          const latest = [...ends].sort()[0] ?? null;
          const through =
            latest !== null && latest >= period.start ? latest : null;
          const soFar =
            through === null || through < period.start
              ? null
              : { start: period.start, end: through };
          return {
            through,
            soFar,
            previous:
              soFar === null
                ? null
                : { start: lastYear(soFar.start), end: lastYear(soFar.end) },
          };
        }
        const previousFull = goalPeriod(
          period.key.replace(/^\d{4}/u, String(year - 1)),
          year - 1,
          now,
        );
        // Batches whose reads row rules refused. Their goals stay in the tree
        // with no numbers, marked unavailable, and no later read of the batch runs.
        const withheld = new Set<string>();
        // The goals of a read, by its key, that no query answers right.
        const uncounted = new Set<string>();
        const emptyGroups = new Set<string>();
        // Assume every batch holds data up to its last complete day. The fact's last date
        // comes back in the same query; when it is earlier, the windows that
        // depend on it are read again below, so the answer is always exact.
        const assumed = soFarOf(
          [...groups.values()].map((group) =>
            endOf(group, lastFullDayOf(group)),
          ),
        );
        const budgetType = deps.pages.record_types.find(
          (type) => type.name === "budget",
        );
        const splitInfo = new Map<string, GoalNode["split"]>();
        // Metrics whose budget read refused with a binding conflict: unavailable, with the code.
        const conflicted = new Set<string>();
        /** Each goal's offered splits and how its budget was entered, from the budget records. */
        async function readBudgets() {
          for (const node of nodes) {
            const metric = metrics.get(node.metric);
            if (!metric) throw new Error("Visible goal metadata missing");
            const dimensions =
              budgetType?.split_by?.[node.metric] ??
              budgetType?.split_by?.[metric.name];
            if (!dimensions) {
              splitInfo.set(node.metric, null);
              continue;
            }
            // Attachment reads select overlapping periods, so budgets that began before the year come too; keep those that reach it.
            let result;
            try {
              result = await deps.records.listByAttachment(
                principal,
                "budget",
                {
                  metric: metric.name,
                  from: addDays(`${String(year)}-01-01`, -6),
                  to: period.end,
                  names: false,
                },
                requestId,
              );
            } catch (error) {
              // A split key bound to two fields makes only this goal's budget unavailable.
              if (bindingConflict(error)) {
                conflicted.add(node.metric);
                splitInfo.set(node.metric, { dimensions, entered_by: null });
                continue;
              }
              // Only the named refusal: this reader may not read that type's records, which looks like none.
              if (
                !(error instanceof ServiceError) ||
                error.status !== 404 ||
                error.code !== "record_type_not_found"
              )
                throw error;
              splitInfo.set(node.metric, { dimensions, entered_by: null });
              continue;
            }
            const overlapping = result.records.filter(
              (record) => record.to !== null && record.to >= period.start,
            );
            const entered = new Set(
              overlapping.flatMap((record) => Object.keys(record.narrow)),
            );
            const onlySplits =
              overlapping.length > 0 &&
              overlapping.every(
                (record) => Object.keys(record.narrow).length === 1,
              );
            splitInfo.set(node.metric, {
              dimensions,
              entered_by:
                onlySplits && entered.size === 1
                  ? ([...entered][0] ?? null)
                  : null,
            });
          }
        }
        /**
         * Every batch's windows and the so-far window they share.
         *
         * Without row rules a batch reads all four windows and its freshness
         * in one query, assuming data up to its last complete day; when a batch's data
         * ends earlier, the two so-far windows are read again. A batch with
         * row rules reads one query per window, so it reads its freshness and
         * the windows that do not depend on the so-far window first, and the
         * so-far windows once every batch's freshness is known. It never
         * reads a window twice: at most 1 + 4 + 2 queries,
         * more only where goals cannot share one (`windowsOf`).
         */
        async function readBatches() {
          const firstRound = await together(
            batches.map(
              (group) => () =>
                windowsOf(
                  group,
                  ruled(group)
                    ? [
                        {
                          fields: [...group.metrics],
                          asked: { full: period, prior_full: previousFull },
                        },
                        { fields: [...group.plans], asked: { full: period } },
                      ]
                    : [
                        {
                          fields: [...group.metrics],
                          asked: {
                            actual: assumed.soFar,
                            before: assumed.previous,
                            full: period,
                            prior_full: previousFull,
                          },
                        },
                        {
                          fields: [...group.plans],
                          asked: { actual: assumed.soFar, full: period },
                        },
                      ],
                  null,
                  true,
                ),
            ),
          );
          const totals = new Map<string, Windows>();
          const ends: string[] = [];
          batches.forEach((group, index) => {
            const read = firstRound[index];
            if (!read) throw new Error("Goals read missing");
            const rawDate = read.through;
            // A withheld batch's freshness still counts when it was read.
            if (rawDate != null) {
              if (
                typeof rawDate !== "string" ||
                !/^\d{4}-\d{2}-\d{2}/u.test(rawDate)
              )
                throw new Error("Goals freshness is not a date");
              ends.push(endOf(group, rawDate));
            }
            if (withheld.has(group.key) || !read.rows) {
              withheld.add(group.key);
              return;
            }
            if (rawDate == null) {
              emptyGroups.add(group.key);
              return;
            }
            totals.set(group.key, read.rows);
          });
          const { through, soFar, previous } = soFarOf(ends);
          // Row-ruled batches read their so-far windows now. A batch read
          // in one query reads them again only when a batch's data ends
          // earlier and so moved the window.
          const moved =
            JSON.stringify([soFar, previous]) !==
            JSON.stringify([assumed.soFar, assumed.previous]);
          const shown = batches.filter(
            (group) => totals.has(group.key) && (moved || ruled(group)),
          );
          const again = await together(
            shown.map(
              (group) => () =>
                windowsOf(
                  group,
                  [
                    {
                      fields: [...group.metrics],
                      asked: { actual: soFar, before: previous },
                    },
                    { fields: [...group.plans], asked: { actual: soFar } },
                  ],
                  null,
                  false,
                ),
            ),
          );
          shown.forEach((group, index) => {
            const read = again[index];
            const rows = totals.get(group.key);
            if (!read?.rows || !rows || withheld.has(group.key)) {
              withheld.add(group.key);
              return;
            }
            rows.actual = read.rows.actual;
            rows.before = read.rows.before;
          });
          return { totals, through, soFar, previous };
        }
        const batches = [...groups.values()];
        // The budget records are Postgres reads: they run beside the queries,
        // and the read waits for both, so none outlives a failed read.
        const [batchRead, budgetRead] = await Promise.allSettled([
          readBatches(),
          readBudgets(),
        ]);
        if (batchRead.status === "rejected") throw batchRead.reason;
        if (budgetRead.status === "rejected") throw budgetRead.reason;
        const { totals, through, soFar, previous } = batchRead.value;
        const requestedSplits: {
          node: PlanNode;
          dimension: string;
          field: string;
          budgeted: boolean;
        }[] = [];
        const splitGroups = new Map<
          string,
          QueryGroup & { batch: string; field: string }
        >();
        for (const asked of input.split ?? []) {
          const separator = asked.lastIndexOf(":");
          const name = asked.slice(0, separator);
          const dimension = asked.slice(separator + 1);
          const node = nodes.find(
            (node) => node.metric === name || fieldOf(node.metric) === name,
          );
          const refuseSplit = (dimensions?: string[]) =>
            new ServiceError(
              400,
              "goals.split_not_offered",
              "Choose an offered goal split.",
              undefined,
              {
                field: "split",
                value: asked,
                rule: "Use a declared budget split dimension.",
                suggestion: dimensions?.length
                  ? `Use ${name}:${dimensions.join(" or ")}.`
                  : "This metric has no offered split. Omit this split.",
              },
            );
          if (!node) throw refuseSplit();
          const metadata = metrics.get(node.metric);
          const field = metadata?.values.breakdowns[dimension];
          const offered = splitInfo.get(node.metric);
          if (!metadata || !field || !offered?.dimensions.includes(dimension))
            throw refuseSplit(offered?.dimensions);
          if (
            requestedSplits.some(
              (split) =>
                split.node.metric === node.metric &&
                split.dimension === dimension,
            )
          )
            continue;
          const budgeted = offered.entered_by === dimension;
          requestedSplits.push({ node, dimension, field, budgeted });
          // A conflicted budget makes the split unavailable: it reads nothing.
          if (conflicted.has(node.metric)) continue;
          const batch = batchKey(metadata);
          const key = `${batch}:${field}`;
          const group = splitGroups.get(key) ?? {
            key,
            batch,
            field,
            dataset: metadata.dataset,
            date: metadata.values.date,
            freshness: freshnessOf(metadata.values),
            metrics: new Set<string>(),
            plans: new Set<string>(),
          };
          group.metrics.add(node.metric);
          if (
            node.target.kind === "budget" &&
            budgeted &&
            metrics.has(planKey(node.metric))
          )
            group.plans.add(planKey(node.metric));
          splitGroups.set(key, group);
        }
        // A batch with no data answers every window empty.
        const EMPTY: Windows = {
          actual: new Map(),
          before: new Map(),
          full: new Map(),
          prior_full: new Map(),
        };
        // Every split group's windows in one query each, read together.
        const splitRows = new Map<string, Windows | null>();
        const splitList = [...splitGroups.values()];
        const splitAnswers = await together(
          splitList.map((scoped) => async (): Promise<Windows | null> => {
            if (withheld.has(scoped.batch)) return null;
            if (emptyGroups.has(scoped.batch)) return EMPTY;
            const read = await windowsOf(
              scoped,
              [
                {
                  fields: [...scoped.metrics],
                  asked: {
                    actual: soFar,
                    before: previous,
                    full: period,
                    prior_full: previousFull,
                  },
                },
                {
                  fields: [...scoped.plans],
                  asked: { actual: soFar, full: period },
                },
              ],
              scoped.field,
              false,
            );
            return read.rows;
          }),
        );
        splitList.forEach((scoped, index) => {
          splitRows.set(scoped.key, splitAnswers[index] ?? null);
        });
        /** Whether no query answers this goal, or its budget, right (`uncounted`). */
        const countsTwoWays = (node: PlanNode, dimension: string | null) => {
          const metric = metrics.get(node.metric);
          if (!metric) return false;
          const batch = batchKey(metric);
          const read = dimension === null ? batch : `${batch}:${dimension}`;
          return [node.metric, planKey(node.metric)].some((key) =>
            uncounted.has(`${read}\0${key}`),
          );
        };
        const unavailableBy = (node: PlanNode, dimension: string | null) =>
          conflicted.has(node.metric)
            ? { unavailable_code: BINDING_CONFLICT }
            : countsTwoWays(node, dimension)
              ? { unavailable_code: COUNTS_TWO_WAYS }
              : {};
        // The numbers of one goal, or of one goal by a split's members, from the reads above.
        function numbers(
          node: PlanNode,
          dimension: string | null,
          budgeted = true,
        ) {
          const metric = metrics.get(node.metric);
          if (!metric) throw new Error("Visible goal metadata missing");
          const group = groups.get(batchKey(metric));
          if (!group) throw new Error("Goal query group missing");
          // A split of a withheld batch is withheld without a read of its own.
          if (
            withheld.has(group.key) ||
            conflicted.has(node.metric) ||
            countsTwoWays(node, dimension)
          )
            return null;
          let windows: Windows;
          if (emptyGroups.has(group.key)) windows = EMPTY;
          else if (dimension === null) {
            const rows = totals.get(group.key);
            if (rows === undefined) return null;
            windows = rows;
          } else {
            const key = `${batchKey(metric)}:${dimension}`;
            if (!splitGroups.has(key))
              throw new Error("Goal split query group missing");
            const rows = splitRows.get(key);
            if (rows === null || rows === undefined) return null;
            windows = rows;
          }
          return goalRows(
            node,
            rules,
            windows,
            budgeted,
            dimension !== null,
            soFar !== null,
          );
        }
        const queryableList = [...queryable].sort();
        const disclosedOwners = new Set<string>();
        async function build(node: PlanNode): Promise<GoalNode> {
          const metadata = metrics.get(node.metric);
          if (!metadata) throw new Error("Visible goal metadata missing");
          const rows = numbers(node, null);
          const [totals] = rows ?? [{ value: "", ...WITHHELD }];
          if (!totals) throw new Error("Goals totals missing");
          const { value: member, ...amounts } = totals;
          if (member !== "")
            throw new Error("A goal total cannot have a member");
          let owner = null;
          // The demo's anonymous viewer is no person: it reads no owner at all.
          if (deps.owners && principal.kind !== "anonymous") {
            try {
              owner = await deps.owners.ownerOf(
                principal,
                node.metric,
                queryableList,
              );
              if (owner !== null) disclosedOwners.add(node.metric);
            } catch (error) {
              // Only the named refusal: an owner this reader may not see answers as no owner.
              if (
                !(error instanceof ServiceError) ||
                error.status !== 404 ||
                error.code !== "metric_not_found"
              )
                throw error;
            }
          }
          return {
            ...amounts,
            unavailable: rows === null,
            ...unavailableBy(node, null),
            metric: {
              key: node.metric,
              dataset: metadata.dataset,
              name: metadata.name,
              label: metadata.label,
              format: metadata.format,
              unit:
                metadata.tags
                  .find((tag) => tag.startsWith("unit:"))
                  ?.slice(5) ?? null,
              direction: node.direction,
              owner,
            },
            target: {
              kind: node.target.kind,
              level: node.target.kind === "level" ? node.target.value : null,
              change:
                node.target.kind === "vs_last_year" ? node.target.value : null,
            },
            split: splitInfo.get(node.metric) ?? null,
            children: await buildAll(node.children),
          };
        }
        // Building runs no query: the numbers are read above. Siblings build
        // together, owner reads included (the demo's visitor reads none).
        const buildAll = (nodes: PlanNode[]): Promise<GoalNode[]> =>
          Promise.all(nodes.map(build));
        const builtTree = await buildAll(tree);
        const builtGuardrails = await buildAll(guardrails);
        const splits: GoalsAnswer["splits"] = [];
        for (const { node, dimension, field, budgeted } of requestedSplits) {
          const rows = numbers(node, field, budgeted);
          splits.push({
            metric: node.metric,
            dimension,
            // A withheld split says nothing past its dimension's name.
            ...(rows === null ? {} : { field }),
            budgeted,
            unavailable: rows === null,
            ...unavailableBy(node, field),
            rows: rows ?? [],
          });
        }
        // A reader's sort orders every level; the plan's split_sort only the
        // splits. Neither changes what a row holds, only where it stands.
        const reads = input.gap ?? plan.target_gap ?? "percent";
        const order: GoalOrder | null =
          input.sort !== undefined
            ? {
                by: input.sort,
                direction: input.direction ?? "asc",
                gap: reads,
                source: "request",
              }
            : plan.split_sort !== undefined
              ? planOrder(plan.split_sort, reads)
              : null;
        const valueNames = readableValueNames(
          deps.pages,
          deps.datasets,
          queryable,
        );
        const ordered =
          order === null
            ? { tree: builtTree, guardrails: builtGuardrails, splits }
            : orderGoals(
                { tree: builtTree, guardrails: builtGuardrails, splits },
                order,
                // The names the reader is shown, as the shell sends them.
                (value, field) =>
                  field === undefined
                    ? value
                    : valueName(value, field, valueNames),
              );
        const answerTree = ordered.tree;
        const answerGuardrails = ordered.guardrails;
        const answerSplits = ordered.splits;
        const summary = {
          goals: 0,
          on_track: 0,
          at_risk: 0,
          off_track: 0,
          no_status: 0,
        };
        for (const node of flattenGoals([...answerTree, ...answerGuardrails])) {
          summary.goals++;
          summary[node.status ?? "no_status"]++;
        }
        const parameters = new URLSearchParams({
          year: String(year),
          plan: selected,
          period: period.key,
        });
        for (const split of splits)
          parameters.append("split", `${split.metric}:${split.dimension}`);
        // The file keeps the order the page showed.
        if (input.sort !== undefined) {
          parameters.set("sort", input.sort);
          parameters.set("direction", input.direction ?? "asc");
          parameters.set("gap", reads);
        }
        parameters.set("format", "csv");
        const answer: GoalsAnswer = {
          plan: {
            key: selected,
            year,
            title: plan.title,
            objective: plan.objective,
            file: plan.file,
            target_gap: plan.target_gap ?? "percent",
            split_sort: plan.split_sort ?? null,
          },
          sort: order,
          plans: plans
            .sort((a, b) =>
              a.team === null
                ? -1
                : b.team === null
                  ? 1
                  : a.team.localeCompare(b.team, "en"),
            )
            .map((plan) => ({
              key: plan.team ?? "company",
              title: plan.title,
              root: metrics.has(plan.root) ? plan.root : null,
              yours: plan.team !== null && principal.roles.includes(plan.team),
            })),
          period: { ...period, through },
          status_rules: plan.status,
          summary,
          tree: answerTree,
          guardrails: answerGuardrails,
          splits: answerSplits,
          left_out: all.length - nodes.length,
          csv_url: `/api/v1/goals?${parameters.toString()}`,
        };
        const bytes =
          Buffer.byteLength(JSON.stringify(answer)) +
          Buffer.byteLength(JSON.stringify(JSON.stringify(answer)));
        if (bytes > 256 * 1024)
          throw new ServiceError(
            400,
            "answer_too_large",
            "The goals answer exceeds one page.",
            undefined,
            {
              field: "answer_bytes",
              value: bytes,
              rule: "A goals answer is at most 256 KiB, including the MCP text copy.",
              suggestion: "Request fewer open splits.",
            },
          );
        return {
          answer,
          rows: summary.goals,
          resourceId: `${String(year)}/${selected}`,
          metrics: [
            `period:${period.key}`,
            ...splits.map(
              (split) => `split:${split.metric}:${split.dimension}`,
            ),
            // Owners are people data: name each one this answer disclosed.
            ...[...disclosedOwners].sort().map((metric) => `owner:${metric}`),
          ],
        };
      },
      requestId,
    );
  };
}
export type GoalsService = ReturnType<typeof createGoalsService>;

export function goalsCsv(answer: GoalsAnswer): string {
  const names = [
    "path",
    "depth",
    "metric",
    "label",
    "kind",
    "so_far",
    "target_to_date",
    "full_target",
    "pace",
    "gap",
    "landing",
    "last_year",
    "status",
    "dimension",
    "value",
    "unavailable",
  ];
  const columns: ResultColumn[] = names.map((name) => ({
    name,
    type: [
      "depth",
      "so_far",
      "target_to_date",
      "full_target",
      "pace",
      "gap",
      "landing",
      "last_year",
    ].includes(name)
      ? "number"
      : "string",
  }));
  const lines = [csvLine(names)];
  function visit(nodes: GoalNode[], path: string[], section: string) {
    for (const node of nodes) {
      const next = [...path, node.metric.label ?? node.metric.name];
      const values = [
        node.so_far,
        node.target_to_date,
        node.full_target,
        node.pace,
        node.gap,
        node.landing,
        node.last_year,
        node.status,
      ];
      lines.push(
        csvLine(
          [
            `${section}/${next.join("/")}`,
            String(path.length),
            node.metric.key,
            node.metric.label,
            node.target.kind,
            ...values,
            null,
            null,
            String(node.unavailable),
          ],
          columns,
        ),
      );
      for (const split of answer.splits.filter(
        (split) => split.metric === node.metric.key,
      ))
        for (const row of split.rows)
          lines.push(
            csvLine(
              [
                `${section}/${next.join("/")}`,
                String(path.length + 1),
                node.metric.key,
                node.metric.label,
                node.target.kind,
                row.so_far,
                row.target_to_date,
                row.full_target,
                row.pace,
                row.gap,
                row.landing,
                row.last_year,
                row.status,
                split.dimension,
                row.value,
                String(split.unavailable),
              ],
              columns,
            ),
          );
      visit(node.children, next, section);
    }
  }
  visit(answer.tree, [], "goals");
  visit(answer.guardrails, [], "guardrails");
  return lines.join("");
}
