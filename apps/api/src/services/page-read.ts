import { z } from "zod";
import {
  pageFilters,
  withBlockChoices,
  type DataDays,
} from "@metrics-book/charts/page-filters";
import { figureRanges } from "@metrics-book/charts/page-queries";
import type { Principal } from "../access/principal.js";
import { anonymousLanes } from "../http/anonymous-limits.js";
import {
  ANONYMOUS_ANSWER_BYTES,
  ANONYMOUS_PAGE_DEADLINE_MS,
  demoRefusal,
  demoResultTooLarge,
} from "../http/anonymous-refusals.js";
import { engineDetailShape } from "../semantic/engine-errors.js";
import type { QueryTimings } from "../semantic/types.js";
import type {
  TableSchema,
  TableLayout,
} from "@metrics-book/charts/page-queries";
import { ALERTS_PART, alertRuleNames } from "./alert-names.js";
import type { AlertService } from "./alerts.js";
import type { PageMetricDescriptor } from "./catalog-shapes.js";
import type { CatalogTreeWithDates } from "./catalog-tree.js";
import { sqlKept } from "./compiled-sql.js";
import { refuseOpenFilters } from "./needed-filters.js";
import {
  refuseUnreadFilters,
  refuseUnusedParameter,
} from "./page-filter-refusals.js";
import { refuseBlockChoices } from "./block-choices.js";
import {
  descriptorMetricNames,
  withHeaderMetrics,
} from "./page-metric-names.js";
import {
  pageAsks,
  partRefusal,
  listedMetricsOf,
  type MetricRef,
  type PageLookups,
  type RefusedPart,
} from "./page-asks.js";
import { GROUPS_WAIT_MS, narrowedBy } from "./shared-lists.js";
import {
  partAnswer,
  type PageAsk,
  MAX_SPLIT_QUERIES,
  planPage,
  type OwnAsk,
  type PlannedQuery,
} from "./page-plan.js";
import {
  exportedSections,
  exportScoped,
  waterfallExportPlan,
} from "./page-read-export.js";
import { inPool, priorityGate } from "./priority-gate.js";
import type { PageAnswer } from "./pages.js";
import {
  openPrepaidRead,
  payPrepaidBatch,
  readsInBrowser,
  type DatasetCatalog,
  type PrepaidRead,
  type QueryAnswer,
  type QueryService,
} from "./query.js";
import { answerApart } from "./apart-answer.js";
import { unstoredQuery } from "./query-unstored.js";
import type { RateLimiter } from "./rate-limit.js";
import { unappliedFigures, type UnappliedFigure } from "./page-unapplied.js";
import { ServiceError } from "./service-error.js";
import {
  PAGE_READ_ANFRA_LANES,
  PAGE_READ_HEAD_START,
  PAGE_READ_LANES,
  PAGE_READ_STORING_LANES,
  resultWriterSlots,
} from "./page-read-lanes.js";

export { ALERTS_PART };
export {
  PAGE_READ_ANFRA_LANES,
  PAGE_READ_HEAD_START,
  PAGE_READ_LANES,
  PAGE_READ_STORING_LANES,
};

// POST /api/v1/pages/{path}/read (docs/specs/2026-12-02-page-query-planner.md,
// D1, D3, D4 and D7): one read per page. The page is decided as reading it is,
// its blocks become asks, the planner merges them, and each planned query runs
// through queryDataset, so Cerbos decides it, the audit records it linked to
// this read, and it is masked for each reader like every other query.

/**
 * The reason a query's own signal is aborted with once its parts are sent or
 * it failed: the same AbortError a bare abort() makes, made once, as each new
 * DOMException captures a stack.
 */
const QUERY_DONE = Object.freeze(
  new DOMException("This operation was aborted", "AbortError"),
);

export const pageReadInput = z.strictObject({
  /** The page's filter bar and its trends' steps, as the page's address holds them. */
  filters: z
    .record(
      z.string().max(1024),
      z.union([z.string().max(8192), z.array(z.string().max(8192)).max(100)]),
    )
    .optional(),
  /** The entity an entity page is for; its address's value without it. */
  parameter: z.string().min(1).max(1024).optional(),
  /** A signed-in interactive page reads a built-in KPI's prior weekly points on inspection. */
  defer_kpi_comparison_series: z.boolean().optional(),
  /** Interactive renders can consume a complete result without a stored query ID. */
  inline_complete: z.boolean().optional(),
  /** Answer the plan, run nothing. */
  plan: z.boolean().default(false),
  /**
   * Read only these blocks, by their place on the page as the reader sees it
   * (`<section>.<block>`), as a block in a person's space does
   * (docs/specs/2026-12-10-your-space.md, Y2). A place not on the page reads
   * nothing.
   */
  blocks: z
    .array(z.string().regex(/^[0-9]{1,4}[.][0-9]{1,4}$/u))
    .min(1)
    .max(20)
    .optional(),
});
export type PageReadInput = z.input<typeof pageReadInput>;

const planPart = z.object({
  block: z.string(),
  part: z.string(),
  priority: z.number().int(),
});
const refusal = z.object({
  status: z.number().int(),
  code: z.string(),
  message: z.string(),
  field: z.string().optional(),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  rule: z.string().optional(),
  suggestion: z.string().optional(),
  /** anfra's own refusal, as the query service redacted it. */
  detail: engineDetailShape.optional(),
});
export const pagePlanAnswer = z.object({
  /** The queries the read runs, top of the page first. */
  queries: z.array(
    z.object({
      dataset: z.string(),
      aql: z.string(),
      priority: z.number().int(),
      parts: z.array(planPart),
      /**
       * The longest its compiled SQL may be kept for the next read:
       * every_day (fixed page dates), utc_day (until midnight UTC) or
       * undated_only (only if it compiles to no date bound). The run keeps
       * it only if its compiled SQL also has no timestamp bound.
       */
      sql_kept: z.enum(["every_day", "utc_day", "undated_only"]),
    }),
  ),
  /**
   * The queries no read runs: the browser sends a table's when a reader opens
   * its first row (a table's `breakdown`). They are outside the limit of 40.
   */
  opens: z.array(
    z.object({
      block: z.string(),
      part: z.string(),
      dataset: z.string(),
      aql: z.string(),
    }),
  ),
  /** The parts refused before any query, such as a metric the reader may not see. */
  refused: z.array(
    planPart.extend({
      error: refusal,
      /** The part's metric is withheld from this reader: no query asks for it. */
      withheld: z.literal(true).optional(),
    }),
  ),
  /**
   * Whether this deployment keeps compiled SQL with dates in it. When it
   * does not, an AML token in the definitions stopped it, and every dated
   * query compiles twice on each read.
   */
  dated_sql: z.object({
    kept: z.boolean(),
    code: z.literal("semantic.sql_not_kept").optional(),
    suggestion: z.string().optional(),
  }),
});
export type PagePlanAnswer = z.infer<typeof pagePlanAnswer>;

/** One interactive detail read, frozen before the page starts executing. */
type DeferredSeries = {
  block: string;
  part: string;
  query: Pick<OwnAsk, "dataset" | "aql" | "input" | "limit" | "page_size">;
};

/** One NDJSON line of a read. */
export type PageReadLine =
  | { deferred: DeferredSeries[] }
  | {
      block: string;
      part: string;
      answer: QueryAnswer<string | null> & {
        table_layout?: TableLayout;
        /** Put together from several queries (apart-answer.ts): no CSV link. */
        joined?: true;
      };
    }
  | {
      block: string;
      part: string;
      error: z.infer<typeof refusal>;
      /**
       * The part's metric is withheld from this reader, a tag masked for
       * them denying every aggregate of it: the read asked for none of it.
       */
      withheld?: true;
    }
  /** An alerts block's rules, as `GET /api/v1/alerts` answers them. */
  | { block: string; part: typeof ALERTS_PART; alerts: AlertAnswer[] }
  /**
   * The read stopped here: an anonymous read's next line would pass its
   * bytes, or its deadline ended.
   */
  | { error: z.infer<typeof refusal> }
  | {
      done: true;
      queries: number;
      /** The days the read's periods end on, which a page held open compares with its own. */
      days: DataDays;
      timings: {
        query: number;
        dataset: string;
        priority: number;
        timings: QueryTimings;
      }[];
      /**
       * The figures a filter, the entity, the period or their own rows do not
       * reach (page-unapplied.ts); absent when every figure follows.
       */
      unapplied?: UnappliedFigure[];
    };

type AlertAnswer = Awaited<ReturnType<AlertService["evaluate"]>>[number];

/** An alerts block of the page: its place and the rules it names, or why they are refused. */
type AlertsBlock = { block: string; priority: number } & (
  { rules: string[] } | { refused: ServiceError }
);

/** A line about one block's part: its answer or its refusal. */
export type PagePartLine = Exclude<
  Extract<PageReadLine, { block: string }>,
  { alerts: unknown }
>;

/**
 * A preview or export render's credential: its page asks `GET /api/v1/alerts`
 * for each alerts block, as the web's preview root does, so the renderer
 * (stack/runner report_previews.py) checks every rule and the datasets its
 * answer names against what the render declared. Its read leaves alerts out.
 */
export const rendersAlertsApart = (principal: Principal): boolean =>
  principal.page_export !== undefined ||
  (principal.kind === "service_account" && principal.id === "report_preview");

/** The line an anonymous read stops with once its next line would pass its bytes. */
const stopLine = (bytes: number): PageReadLine => ({
  error: refusalOf(demoResultTooLarge(bytes)),
});

/** The line an anonymous read stops with once its deadline ends. */
const deadlineLine = (ms: number): PageReadLine => ({
  error: refusalOf(
    demoRefusal(
      "demo_busy",
      ms,
      `An anonymous page read ends within ${String(ms)} ms.`,
    ),
  ),
});

/** A refusal as a part's line carries it: its status, code and why. */
export const refusalOf = (error: ServiceError): z.infer<typeof refusal> =>
  partRefusal(error);

/** What the read needs of the page and catalog services, each as the reader may see it. */
export type PageReadCatalog = {
  getMetric(
    principal: Principal,
    input: { name: string },
  ): Promise<{
    values?: { date: string | null } | null;
    where_it_sits?: {
      children: readonly { dataset?: string; metric: string }[];
    } | null;
  }>;
  pageMetricDescriptors(
    principal: Principal,
    names: readonly string[],
  ): Promise<Record<string, Pick<PageMetricDescriptor, "values">>>;
  catalogTree(
    principal: Principal,
    input: { value_dates: true },
  ): Promise<
    Pick<CatalogTreeWithDates, "value_dates"> & {
      datasets: readonly { name: string }[];
      domains: readonly {
        name: string | null;
        metrics: readonly {
          name: string;
          dataset: string;
          tier: string | null;
          tags?: string[];
        }[];
      }[];
    }
  >;
  tableSchema(
    principal: Principal,
    input: { name: string },
  ): Promise<TableSchema>;
};

type Deps = {
  pages: {
    getPage(
      principal: Principal,
      path: string,
      requestId: string,
      mode: "plan",
    ): Promise<
      Pick<
        PageAnswer,
        | "sections"
        | "filter_definitions"
        | "filters"
        | "parameter"
        | "areas"
        | "days"
      > &
        Partial<
          Pick<PageAnswer, "record_types" | "exports" | "header" | "kind">
        >
    >;
  };
  catalog: { forPrincipal(principal: Principal): PageReadCatalog };
  queries: Pick<
    QueryService,
    | "queryDataset"
    | "queryPageDataset"
    | "readAuditFailure"
    | "weekStarts"
    | "metricWithholding"
    | "fieldsMissed"
    | "measureGroups"
  >;
  datasets: Pick<
    DatasetCatalog,
    "rowRules" | "semanticSourceDigest" | "fixedCalendarSource" | "textField"
  >;
  /** Answers the page's alerts blocks inside the read. */
  alerts?: Pick<AlertService, "evaluateInRead">;
  limiter: RateLimiter;
  /** The bytes an anonymous read may send, its stop line included. */
  anonymousAnswerBytes?: number;
  /** How long an anonymous read may run before it stops; tests shorten it. */
  anonymousDeadlineMs?: number;
};

/** Whether dated compiled SQL is kept here, and how to make it so. */
function datedSql(
  catalog: Pick<DatasetCatalog, "semanticSourceDigest" | "fixedCalendarSource">,
): PagePlanAnswer["dated_sql"] {
  if (
    catalog.semanticSourceDigest !== undefined &&
    catalog.fixedCalendarSource === true
  )
    return { kept: true };
  return {
    kept: false,
    code: "semantic.sql_not_kept",
    suggestion:
      "Run mb check in the project: its semantic.sql_not_kept warning names the AML token that reads the clock or calls an unlisted function. Rewrite it with fixed dates or a listed function, and deploy.",
  };
}

/**
 * What a reader inside the api, never a caller, asks of a read: the
 * Markdown export reads its page through the screen's read with these.
 */
export type PageReadOptions = {
  /** Plans no spark series: a reader that writes figures draws none. */
  figuresOnly?: boolean;
  /** Markdown reads the header separately with its export conditions. */
  skipHeader?: boolean;
  /**
   * Which parts keep a stored result, for a reader that links to some.
   * A query none of whose parts is kept is answered without storing it.
   */
  stores?: (part: { block: string; part: string }) => boolean;
  /**
   * Plans the read as a person's open page plans it, for the answer warm-up
   * (answer-warm-up.ts), which reads as a service account for each reader
   * shape and must plan the queries that shape's people send.
   */
  interactive?: boolean;
  /**
   * Answers the series of the trend metrics the page does not open on too
   * (`closedTrends`), for the compile ahead (compile-pages-ahead.ts). The read
   * plans and runs none of them.
   */
  closedTrends?: boolean;
  /** Which alerts blocks the read answers, for a reader that shows some. */
  alerts?: (block: string) => boolean;
};

/** How long a read waits to learn which figures its filters miss. */
const UNAPPLIED_WAIT_MS = 2_000;

/** A KPI tile's weekly points, drawn and never written. */
const SPARK_PART = /:(?:spark|previous_spark)$/u;

/**
 * The catalog reads the asks need, each as this principal may see it, each
 * once. A page read and an app's read (app-reads.ts) plan by these.
 */
export function catalogLookups(
  catalog: PageReadCatalog,
  principal: Principal,
  sections: Parameters<typeof descriptorMetricNames>[0],
  withholding:
    ReturnType<NonNullable<QueryService["metricWithholding"]>> | undefined,
): PageLookups {
  let descriptorNames: string[] | undefined;
  let descriptors:
    ReturnType<PageReadCatalog["pageMetricDescriptors"]> | undefined;
  // The page is planned twice where a source is behind, and a lookup can
  // write an audit row: each name is asked for once.
  const once = <K, T>(keyOf: (asked: K) => string, ask: (asked: K) => T) => {
    const answers = new Map<string, T>();
    return (asked: K) => {
      const name = keyOf(asked);
      const answer = answers.get(name) ?? ask(asked);
      answers.set(name, answer);
      return answer;
    };
  };
  const nameOf = (ref: MetricRef) => `${ref.dataset}.${ref.metric}`;
  const metric = once(nameOf, (ref: MetricRef) =>
    catalog.getMetric(principal, { name: nameOf(ref) }),
  );
  let tree: ReturnType<PageReadCatalog["catalogTree"]> | undefined;
  const catalogTree = () =>
    (tree ??= catalog.catalogTree(principal, { value_dates: true }));
  return {
    async date(ref) {
      const name = `${ref.dataset}.${ref.metric}`;
      // The page's own metrics in one catalog read, as the page's
      // descriptors are built; any other metric reads its definition.
      const names = (descriptorNames ??= descriptorMetricNames(sections));
      if (names.includes(name)) {
        descriptors ??= catalog.pageMetricDescriptors(principal, names);
        const descriptor = (await descriptors)[name];
        if (descriptor !== undefined) return descriptor.values?.date ?? null;
      }
      if (tree !== undefined) {
        const dates = (await tree).value_dates;
        if (dates !== undefined && Object.hasOwn(dates, name))
          return dates[name] ?? null;
      }
      return (await metric(ref)).values?.date ?? null;
    },
    async terms(ref) {
      const answer = await metric(ref);
      return (answer.where_it_sits?.children ?? []).map((child) => ({
        dataset: child.dataset ?? ref.dataset,
        metric: child.metric,
      }));
    },
    async datasets() {
      return (await catalogTree()).datasets.map((dataset) => dataset.name);
    },
    schema: once(
      (name: string) => name,
      (name) => catalog.tableSchema(principal, { name }),
    ),
    ...(withholding !== undefined && {
      withheld: once(nameOf, (ref: MetricRef) =>
        withholding.withheld(ref.dataset, ref.metric),
      ),
    }),
    async metrics() {
      return listedMetricsOf((await catalogTree()).domains);
    },
  };
}

export function createPageRead(deps: Deps) {
  /**
   * The plan's `apart`: figures that count the same thing by different joins
   * read in queries of their own, as do those whose joins nobody can read. Only
   * a dataset the page asks two figures of is looked up. Where the lookup
   * itself fails they stay together: the query service checks each query
   * again and refuses it rather than answer wrong.
   */
  async function measuresKeptApart(
    asks: readonly PageAsk[],
  ): Promise<Pick<Parameters<typeof planPage>[1], "apart">> {
    const read = deps.queries.measureGroups;
    if (read === undefined) return {};
    const asked = new Map<string, Set<string>>();
    for (const ask of asks)
      if (ask.kind === "scalar")
        asked.set(
          ask.dataset,
          (asked.get(ask.dataset) ?? new Set()).add(ask.metric),
        );
    const signal = AbortSignal.timeout(GROUPS_WAIT_MS);
    const groupings = new Map(
      await Promise.all(
        [...asked]
          .filter(([, metrics]) => metrics.size > 1)
          .map(
            async ([dataset]) =>
              [
                dataset,
                await read(dataset, signal).catch(() => undefined),
              ] as const,
          ),
      ),
    );
    return {
      apart: (group) => {
        const [first] = group;
        const grouping = first && groupings.get(first.dataset);
        if (!first || !grouping) return [[...group]];
        return grouping(
          group.map((ask) => ask.metric),
          [first.date, ...narrowedBy(first.input)],
        ).map((metrics) => group.filter((ask) => metrics.includes(ask.metric)));
      },
    };
  }

  /** Decides the page as reading it does, then plans its queries. */
  async function prepare(
    principal: Principal,
    path: string,
    raw: PageReadInput,
    requestId: string,
    options: PageReadOptions,
  ) {
    const input = pageReadInput.parse(raw);
    const page = await deps.pages.getPage(principal, path, requestId, "plan");
    // The page's own days, so this read and what draws it end on the same
    // one. An export reads its page as of the day it was asked for
    // (docs/specs/2026-12-02-page-query-planner.md, D5).
    const { days } = page;
    refuseUnreadFilters(page, input.filters ?? {}, deps.queries.weekStarts);
    refuseUnusedParameter(page, input.parameter);
    const filters = pageFilters(
      page.filter_definitions ?? [],
      input.filters ?? {},
      { ...days, weekStarts: deps.queries.weekStarts, shown: page.filters },
    );
    refuseOpenFilters(page.filter_definitions ?? [], input.filters ?? {});
    const entity = page.parameter;
    // A plan answers someone who asked for this very step or split. A page
    // opened on an address whose step no longer fits its period draws the
    // author's, and so does one whose split is gone.
    if (input.plan)
      refuseBlockChoices(page.sections, input.filters ?? {}, filters);
    // Named before a format leaves a block out, as the browser names them.
    const sections = exportedSections(
      {
        ...page,
        sections: withBlockChoices(page.sections, input.filters ?? {}),
      },
      principal.page_export?.format,
      principal.page_export?.block,
    );
    // Which metrics no aggregate of may reach this reader: the read leaves
    // them out of its queries. The plan prover still checks every query.
    const withholding = deps.queries.metricWithholding?.(principal);
    const lookups = catalogLookups(
      deps.catalog.forPrincipal(principal),
      principal,
      withHeaderMetrics(sections, page.header),
      withholding,
    );
    const only = input.blocks === undefined ? undefined : new Set(input.blocks);
    const asked = (days: DataDays) => {
      const own = { ...filters, days };
      return pageAsks(
        {
          sections,
          filters: own,
          figures: (ref) =>
            figureRanges(own, page.filters.length > 0, days, ref),
          parameter:
            entity === null
              ? null
              : {
                  dimension: entity.dimension,
                  value: input.parameter ?? entity.value,
                  ...(entity.choices !== undefined && {
                    choices: entity.choices,
                  }),
                },
          ...(page.kind !== undefined && { kind: page.kind }),
          ...(page.header !== undefined && { header: page.header }),
          skipHeader: options.skipHeader === true,
          anonymous: principal.kind === "anonymous",
          exported: principal.page_export !== undefined,
          areas: page.areas,
          recordTypes: page.record_types,
          closedTrends: options.closedTrends === true,
        },
        lookups,
        only,
      );
    };
    const {
      asks: found,
      refused,
      closed: closedTrends,
      opens,
    } = await asked(days);
    // What the page's bound counts (`planPage`): the same lookups, each once.
    const { late, ...shared } = days;
    const onTime = late === undefined ? undefined : (await asked(shared)).asks;
    await withholding?.record(requestId);
    const alerts =
      principal.kind === "anonymous" ||
      rendersAlertsApart(principal) ||
      deps.alerts === undefined
        ? []
        : alertsBlocks(sections, input.blocks).filter(
            ({ block }) => options.alerts?.(block) ?? true,
          );
    // Asked once the read runs, beside its queries. Markdown asks on its own.
    const unapplied = async (signal: AbortSignal) => {
      const { fieldsMissed } = deps.queries;
      if (fieldsMissed === undefined || options.figuresOnly) return [];
      return unappliedFigures(
        {
          sections,
          header: options.skipHeader ? undefined : page.header,
          filters: filters.input.filters,
          definitions: page.filter_definitions ?? [],
          entity,
        },
        {
          ...lookups,
          missed: (dataset, metrics, fields) =>
            fieldsMissed(principal, dataset, metrics, fields, signal),
        },
        input.blocks === undefined ? undefined : new Set(input.blocks),
      );
    };
    // A spark is dropped as an ask, never as a planned query, so a query it
    // shares with a drawn part still reads for that part.
    const drawn = (asks: PageAsk[]) =>
      options.figuresOnly
        ? asks.filter((ask) => ask.kind !== "own" || !SPARK_PART.test(ask.part))
        : asks;
    const asks = drawn(found);
    const deferKpiComparisons =
      input.defer_kpi_comparison_series === true &&
      (principal.kind === "person" || options.interactive === true) &&
      principal.page_export === undefined;
    const scope = principal.page_export;
    const plan = planPage(asks, {
      ...(await measuresKeptApart(asks)),
      ...(scope && {
        waterfall: waterfallExportPlan(scope, [
          filters.range,
          filters.comparison,
        ]),
      }),
      deferKpiComparisons,
      onTime: onTime && drawn(onTime),
      ruled: (dataset) => (deps.datasets.rowRules?.(dataset) ?? []).length > 0,
    });
    if (scope === undefined) {
      const deferred: DeferredSeries[] = [];
      const eager = asks.filter((ask) => {
        if (!deferKpiComparisons || ask.kind !== "own" || !ask.onKpiInspection)
          return true;
        const { block, part, dataset, aql, input, limit, page_size } = ask;
        deferred.push({
          block,
          part,
          query: { dataset, aql, input, limit, page_size },
        });
        return false;
      });
      return {
        input,
        days,
        asks: eager,
        deferred,
        planned: plan,
        refused,
        alerts,
        closedTrends,
        opens,
        withholding,
        unapplied,
      };
    }
    const { planned, outside } = exportScoped(scope, plan);
    return {
      input,
      days,
      asks,
      deferred: [],
      planned,
      refused: [...refused, ...outside],
      alerts,
      closedTrends,
      // An export prints a page and opens no row.
      opens: [],
      withholding,
      unapplied,
    };
  }

  return {
    /**
     * Decides the page and plans its queries, so a refusal of the whole read
     * answers before any line is sent. `plan` is the plan; `run` runs it top
     * of the page first, hands each part's line to `emit` as its query lands,
     * then the totals. A refused query refuses its parts; the rest still reads.
     */
    async start(
      principal: Principal,
      path: string,
      raw: PageReadInput,
      requestId: string,
      options: PageReadOptions = {},
    ) {
      // The opening token is counted while the page is decided and planned,
      // so its round trip is off the read's path. Nothing runs before it
      // clears, and a read refused while planning has still been counted.
      const parsed = pageReadInput.safeParse(raw);
      const opening =
        parsed.success && !parsed.data.plan
          ? openPrepaidRead(deps.limiter, principal, true)
          : undefined;
      // Planning's own refusal answers first; this one is then not needed.
      opening?.catch(() => undefined);
      // A read ahead of a click plans nothing it may not run.
      if (principal.prefetch !== undefined) await opening;
      const {
        input,
        days,
        asks,
        planned,
        refused,
        deferred,
        alerts,
        closedTrends,
        opens,
        withholding,
        unapplied,
      } = await prepare(principal, path, raw, requestId, options);
      const plan: PagePlanAnswer = {
        queries: planned.map((query) => ({
          dataset: query.dataset,
          aql: query.aql,
          priority: query.priority,
          parts: query.parts.map(({ block, part, priority }) => ({
            block,
            part,
            priority,
          })),
          sql_kept: sqlKept(deps.datasets, query.aql, query.input),
        })),
        refused: refused.map(({ block, part, priority, error, withheld }) => ({
          block,
          part,
          priority,
          error: refusalOf(error),
          ...(withheld && { withheld }),
        })),
        opens: opens.map(({ block, part, dataset, aql }) => ({
          block,
          part,
          dataset,
          aql,
        })),
        dated_sql: datedSql(deps.datasets),
      };
      // The opening token pays the first dataset's batch; each further
      // dataset draws one more, as a goals read does. A plan runs nothing.
      const prepaid = input.plan
        ? undefined
        : await (opening ?? openPrepaidRead(deps.limiter, principal, true));
      // The read's queries decide each tag as its withheld lookups did, once.
      if (prepaid !== undefined) withholding?.adopt(prepaid);
      return {
        plan,
        /**
         * Each query the read sends, planned or deferred, as the query
         * service keys its compiled SQL: what compiling ahead compiles.
         */
        requests: [...planned, ...deferred.map(({ query }) => query)].map(
          ({ dataset, aql, input }) => ({ dataset, aql, input }),
        ),
        /** The series of the trend metrics the page does not open on, when asked for; `run` sends none. */
        closedTrends: closedTrends.map(({ dataset, aql, input }) => ({
          dataset,
          aql,
          input,
        })),
        /** The asks the plan answers, each with the query its block runs on its own. */
        asks,
        /** The alerts blocks the read answers, each with the rules it evaluates. */
        alerts: alerts.flatMap((each) =>
          "rules" in each ? [{ block: each.block, rules: each.rules }] : [],
        ),
        run: (
          emit: (line: PageReadLine) => Promise<void> | void,
          responseSignal?: AbortSignal,
        ) => {
          if (prepaid === undefined)
            throw new Error("A plan-only read runs nothing");
          return run(
            principal,
            planned,
            alerts,
            deferred,
            refused,
            requestId,
            prepaid,
            input.inline_complete === true,
            days,
            options.stores,
            unapplied,
            emit,
            responseSignal,
          );
        },
      };
    },
  };

  async function run(
    principal: Principal,
    planned: readonly PlannedQuery[],
    alerts: readonly AlertsBlock[],
    deferred: DeferredSeries[],
    refused: readonly RefusedPart[],
    requestId: string,
    prepaid: PrepaidRead,
    inlineComplete: boolean,
    days: DataDays,
    stores: PageReadOptions["stores"],
    unapplied: (signal: AbortSignal) => Promise<UnappliedFigure[]>,
    emit: (line: PageReadLine) => Promise<void> | void,
    responseSignal?: AbortSignal,
  ) {
    const anonymous = principal.kind === "anonymous";
    const cap = deps.anonymousAnswerBytes ?? ANONYMOUS_ANSWER_BYTES;
    const deadlineMs = deps.anonymousDeadlineMs ?? ANONYMOUS_PAGE_DEADLINE_MS;
    // Room for the line that stops the read, whatever stops it.
    const stopBytes =
      Math.max(
        Buffer.byteLength(JSON.stringify(stopLine(Number.MAX_SAFE_INTEGER))),
        Buffer.byteLength(JSON.stringify(deadlineLine(deadlineMs))),
      ) + 1;
    const sent = { bytes: 0, overflow: false, late: false, past: 0 };
    // Stops the queries still running once the read stops.
    const stopped = new AbortController();
    const signal = responseSignal
      ? AbortSignal.any([responseSignal, stopped.signal])
      : stopped.signal;
    // An anonymous read runs at most `deadlineMs`: then its queries stop
    // and, once they settle, it ends with the deadline's line.
    const deadline = anonymous
      ? setTimeout(() => {
          if (sent.overflow) return;
          sent.overflow = true;
          sent.late = true;
          stopped.abort();
        }, deadlineMs)
      : undefined;
    const send = async (line: PageReadLine) => {
      if (sent.overflow) return;
      if (anonymous) {
        const bytes = Buffer.byteLength(JSON.stringify(line)) + 1;
        if (sent.bytes + bytes + stopBytes > cap) {
          // Its line goes once the queries settle, on its own: carried with
          // the lines before it, it would not wait for the client to take
          // them, and the visitor's slot would come back with them unsent.
          sent.overflow = true;
          sent.past = sent.bytes + bytes;
          stopped.abort();
          return;
        }
        sent.bytes += bytes;
      }
      await emit(line);
    };
    const timings: Extract<PageReadLine, { done: true }>["timings"] = [];
    // Which figures nothing narrows, asked beside the queries and never in
    // their way: a check that fails or is slow leaves them unmarked, as a
    // query's own warnings are left out past their budget.
    const unreached = unapplied(
      AbortSignal.any([stopped.signal, AbortSignal.timeout(UNAPPLIED_WAIT_MS)]),
    ).catch(() => []);
    // An answer is stored unless nothing will link to it: a browser render
    // that takes it whole, or an api reader keeping none of its parts. An
    // export's answers are always stored.
    const storesAnswer = (query: PlannedQuery) =>
      query.requiresStoredResult ||
      principal.page_export !== undefined ||
      !(
        (inlineComplete &&
          (anonymous ||
            (principal.kind === "person" && principal.via === "browser"))) ||
        (stores !== undefined && !query.parts.some(stores))
      );
    // The query nearest the top of the page reaches anfra first.
    const gate = priorityGate(PAGE_READ_ANFRA_LANES);
    // Its stored answers, published or publishing, hold at most these.
    const writers = resultWriterSlots();
    // An answer whose result row is still being written waits here, not in
    // its lane, and its parts go once the row commits. A failed insert of
    // the read's rows, or a send that fails, stops the read: nothing more is
    // sent, and it fails.
    const sending: Promise<void>[] = [];
    let failed: { error: unknown } | undefined;
    let thrown: { error: unknown } | undefined;
    const fail = (error: unknown) => {
      failed ??= { error };
      stopped.abort();
    };
    // Queries added for measures one query would answer wrong, inside the
    // bound of a plan that splits.
    let split = planned.length;
    const splitMore = (queries: number) => {
      split += queries - 1;
      if (split > MAX_SPLIT_QUERIES)
        throw new ServiceError(
          400,
          "page.too_many_queries",
          "This page needs more queries than one page read may run.",
          undefined,
          {
            field: "blocks",
            value: split,
            rule: `A page read runs at most ${String(MAX_SPLIT_QUERIES)} queries once its figures are split.`,
            suggestion:
              "Move some blocks to a page of their own, or ask for fewer of the page's blocks.",
          },
        );
    };
    // Each planned dataset's payment, begun as the read starts (below).
    const payments = new Map<string, Promise<void>>();
    const run = (query: PlannedQuery, index: number) => async () => {
      if (sent.overflow) return;
      signal.throwIfAborted();
      try {
        // A payment refused as the read started refuses the dataset's
        // queries with it, and takes no second token.
        await (payments.get(query.dataset) ??
          payPrepaidBatch(prepaid, principal, query.dataset));
        // Each answer's lease ends once its parts are sent.
        const child = new AbortController();
        let handed = false;
        try {
          let written: Promise<void> | undefined;
          const queryDataset = storesAnswer(query)
            ? deps.queries.queryDataset
            : (deps.queries.queryPageDataset ?? deps.queries.queryDataset);
          const ask = async (aql: string) => {
            const answer = await queryDataset(
              principal,
              {
                dataset: query.dataset,
                aql,
                input: query.input,
                ...(query.limit !== undefined && { limit: query.limit }),
                ...(query.page_size !== undefined && {
                  page_size: query.page_size,
                }),
              },
              {
                requestId,
                ...(query.exportWaterfall && {
                  boundByExport: { waterfall: query.exportWaterfall },
                }),
                ...(query.entityRead && { boundByExport: "entity" }),
                responseSignal: AbortSignal.any([child.signal, signal]),
                prepaid,
                okWritten: (commit) => {
                  const before = written;
                  written =
                    before === undefined
                      ? commit
                      : Promise.all([before, commit]).then(() => undefined);
                  // Nobody waits for it where a query after this one fails.
                  void written.catch(() => undefined);
                },
                anfraGate: gate(index, signal),
                place: { rank: index, read: requestId },
                // A stored answer is sent before its stored result lands.
                publishInBackground: true,
                resultWriters: writers,
              },
            );
            timings.push({
              query: index,
              dataset: query.dataset,
              priority: query.priority,
              timings: answer.timings,
            });
            return answer;
          };
          // A script that reads a CSV file needs one stored result, and an
          // export's bridge is granted by its whole text (page-export-conditions.ts).
          const answer: Extract<PageReadLine, { answer: unknown }>["answer"] =
            query.requiresStoredResult || query.exportWaterfall
              ? await ask(query.aql)
              : await answerApart(query.aql, ask, splitMore);
          // Split every part before sending any, so a part the answer cannot
          // be split for refuses them all and none gets both. A split that
          // fails after the result row was handed on waits for that row
          // first, so a failed insert still refuses the whole read.
          let owns;
          try {
            owns = query.parts.map(
              (part) => [part, partAnswer(answer, part)] as const,
            );
          } catch (error) {
            if (written !== undefined) await written;
            throw error;
          }
          // A query's parts are handed over together, in order, so the
          // stream can carry them as one chunk.
          const sendParts = async () => {
            await Promise.all(
              owns.map(([part, own]) =>
                send({
                  block: part.block,
                  part: part.part,
                  answer: part.tableLayout
                    ? { ...own, table_layout: part.tableLayout }
                    : own,
                }),
              ),
            );
          };
          if (written === undefined) await sendParts();
          else {
            const commit = written;
            handed = true;
            sending.push(
              (async () => {
                try {
                  // On record first (rule 5), then sent.
                  await commit;
                  if (failed === undefined) await sendParts();
                } catch (error) {
                  fail(error);
                } finally {
                  child.abort(QUERY_DONE);
                }
              })(),
            );
          }
        } finally {
          if (!handed) child.abort(QUERY_DONE);
        }
      } catch (error) {
        // The read's rows go out together: one failed insert refuses the
        // whole read, not only the queries whose rows it held.
        const lost = deps.queries.readAuditFailure?.(prepaid);
        if (lost !== undefined) {
          fail(lost);
          return;
        }
        // A query the stop cut short has nothing left to send.
        if (stopped.signal.aborted) return;
        if (!(error instanceof ServiceError)) throw error;
        for (const part of query.parts)
          await send({
            block: part.block,
            part: part.part,
            error: refusalOf(error),
          });
      }
    };
    /**
     * An alerts block's rules, decided and audited as `GET /api/v1/alerts`
     * decides them, their value queries carried by this read.
     */
    const evaluate = (alerts: AlertsBlock, rank: number) => async () => {
      if (sent.overflow || deps.alerts === undefined) return;
      signal.throwIfAborted();
      let line: PageReadLine;
      if ("refused" in alerts) {
        await send({
          block: alerts.block,
          part: ALERTS_PART,
          error: refusalOf(alerts.refused),
        });
        return;
      }
      try {
        line = {
          block: alerts.block,
          part: ALERTS_PART,
          alerts: await deps.alerts.evaluateInRead(
            principal,
            alerts.rules,
            {
              requestId,
              place: { rank, read: requestId },
              resultWriters: writers,
              // A browser session's read paid one token for all of it, its
              // alerts' value queries included; any other caller pays each.
              ...(readsInBrowser(principal) && {
                query: async (asker, input, options) => {
                  await payPrepaidBatch(prepaid, asker, input.dataset);
                  return unstoredQuery(deps.queries)(asker, input, {
                    ...options,
                    prepaid,
                  });
                },
              }),
            },
            signal,
          ),
        };
      } catch (error) {
        if (stopped.signal.aborted) return;
        if (!(error instanceof ServiceError)) throw error;
        line = {
          block: alerts.block,
          part: ALERTS_PART,
          error: refusalOf(error),
        };
      }
      await send(line);
    };
    try {
      if (deferred.length) await send({ deferred });
      for (const { block, part, error, withheld } of refused)
        await send({
          block,
          part,
          error: refusalOf(error),
          ...(withheld && { withheld }),
        });
      // Every planned dataset's batch is paid now, in plan order and together,
      // so a later batch's token is not a round trip on its first query's
      // path; its queries still wait for it to clear. A read stopped early
      // has paid for the batches it planned.
      for (const dataset of new Set(planned.map((query) => query.dataset))) {
        const payment = payPrepaidBatch(prepaid, principal, dataset);
        // Awaited by the dataset's queries; a refusal is theirs to answer.
        payment.catch(() => undefined);
        payments.set(dataset, payment);
      }
      // Top of the page first: an alerts block takes its place among the
      // planned queries by its priority, and the rank of the query after it.
      const work: (() => Promise<void>)[] = [];
      let next = 0;
      for (const [index, query] of planned.entries()) {
        while (
          next < alerts.length &&
          (alerts[next]?.priority ?? 0) < query.priority
        ) {
          const block = alerts[next++];
          if (block !== undefined) work.push(evaluate(block, index));
        }
        work.push(run(query, index));
      }
      for (const block of alerts.slice(next))
        work.push(evaluate(block, planned.length));
      if (anonymous) await anonymousLanes(principal, work);
      // A stored answer holds a result connection until it finishes, and a
      // kept answer replays outside the gate, so a read that stores any
      // answer never holds more than PAGE_READ_STORING_LANES of
      // QUERY_RESULT_CONNECTIONS.
      else
        await inPool(
          work,
          planned.some(storesAnswer)
            ? PAGE_READ_STORING_LANES
            : PAGE_READ_LANES,
          PAGE_READ_HEAD_START,
        );
    } catch (error) {
      // The stop a failure caused is not what the read reports.
      thrown = { error };
    } finally {
      // Every answer handed on settles before the read ends, on any path.
      await Promise.all(sending);
      clearTimeout(deadline);
    }
    // No done line over a row that never reached the record.
    if (failed === undefined) {
      const lost = deps.queries.readAuditFailure?.(prepaid);
      if (lost !== undefined) failed = { error: lost };
    }
    if (failed !== undefined) throw failed.error;
    if (thrown !== undefined) throw thrown.error;
    if (sent.late) {
      await emit(deadlineLine(deadlineMs));
      return;
    }
    if (!sent.overflow) {
      timings.sort((left, right) => left.query - right.query);
      const missed = await unreached;
      await send({
        done: true,
        queries: planned.length,
        days,
        timings,
        ...(missed.length > 0 && { unapplied: missed }),
      });
    }
    // A part passed the cap, or the done line itself would have.
    if (sent.overflow) await emit(stopLine(sent.past));
  }
}
export type PageRead = ReturnType<typeof createPageRead>;

/** Alert value queries one page read may run: two a rule, the period and its comparison. */
export const MAX_PAGE_ALERT_QUERIES = 40;
const ALERT_QUERIES_PER_RULE = 2;

/**
 * The page's alerts blocks, top of the page first, each with the rules it
 * names as the screen sends them to `GET /api/v1/alerts`, and refused as that
 * route refuses them. A block that names no rule reads nothing: the screen
 * asks for one.
 */
function alertsBlocks(
  sections: readonly {
    blocks: readonly Readonly<Record<string, unknown>>[];
  }[],
  only: readonly string[] | undefined,
): AlertsBlock[] {
  const found: AlertsBlock[] = [];
  let priority = 0;
  // Alert queries of the blocks read so far, top of the page first: a block
  // that would take the read past its cap is refused, and runs nothing.
  let alertQueries = 0;
  for (const [sectionIndex, section] of sections.entries())
    for (const [blockIndex, entry] of section.blocks.entries()) {
      const block = `${String(sectionIndex)}.${String(blockIndex)}`;
      const at = priority++;
      const inputs = entry.alerts;
      if (inputs === undefined || (only !== undefined && !only.includes(block)))
        continue;
      const named =
        typeof inputs === "object" && inputs !== null && "rules" in inputs
          ? inputs.rules
          : undefined;
      const names =
        typeof named === "string"
          ? [named]
          : Array.isArray(named)
            ? named.filter((rule: unknown) => typeof rule === "string")
            : [];
      if (names.length === 0) continue;
      const rules = alertRuleNames.safeParse(names.join(","));
      if (rules.success) {
        const asks = rules.data.length * ALERT_QUERIES_PER_RULE;
        if (alertQueries + asks > MAX_PAGE_ALERT_QUERIES) {
          found.push({
            block,
            priority: at,
            refused: new ServiceError(
              400,
              "page.too_many_queries",
              "This page's alerts need more queries than one page read may run.",
              undefined,
              {
                field: "rules",
                value: alertQueries + asks,
                rule: `A page read runs at most ${String(MAX_PAGE_ALERT_QUERIES)} alert queries, ${String(ALERT_QUERIES_PER_RULE)} a rule.`,
                suggestion: `Move this alerts block to a sub page: ${block}.`,
              },
            ),
          });
          continue;
        }
        alertQueries += asks;
      }
      found.push(
        rules.success
          ? { block, priority: at, rules: rules.data }
          : {
              block,
              priority: at,
              refused: new ServiceError(
                400,
                "invalid_query",
                "The alerts block names its rules in a form an alerts request refuses.",
                undefined,
                {
                  field: "rules",
                  rule: rules.error.issues[0]?.message ?? "1 to 20 rule names",
                  suggestion: "Name 1 to 20 alert rules, each once.",
                },
              ),
            },
      );
    }
  return found;
}
