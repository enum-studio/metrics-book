import {
  waterfallOf,
  waterfallRanges,
  waterfallRequests,
  waterfallRefs,
} from "@metrics-book/charts/waterfall";
import type {
  PeriodFilters,
  QueryInput,
  Range,
} from "@metrics-book/charts/page-filters";
import { filtersOfBlock } from "@metrics-book/charts/drawn-refs";
import {
  filtersFor,
  metricKey,
  sparkRanges,
  trendRanges,
} from "@metrics-book/charts/page-filters";
import {
  drawnByScript,
  figureAql,
  figureMetric,
  figureOf,
  HEADER_BLOCK,
  headerDimensions,
  headerLabel,
  headerOf,
  headerQuery,
  mapDataset,
  mapHeatOf,
  mapHeatQuery,
  mapMetricPlanned,
  mapQuery,
  partNames,
  pivotDataset,
  pivotOf,
  pivotParts,
  pivotQuery,
  readPlansTable,
  seriesAql,
  statementLabel,
  statementQuery,
  tableColumnsQuery,
  tableComparison,
  tableDataset,
  passOverHidden,
  tableDatasetOrder,
  tableParts,
  tableQuery,
  tableRecordKey,
  tableTotalQuery,
  tableWaiting,
  tableWithout,
  tilesUndated,
  trendTabPlanned,
  undatedScalarAql,
  type FigureFilter,
  type PageHeader,
  type PartPeriod,
  type Grain,
  type TableSchema,
} from "@metrics-book/charts/page-queries";
import {
  statementColumnsAql,
  statementCompares,
  statementGrain,
  statementGroups,
  statementLines,
  statementParts,
} from "@metrics-book/charts/profit-and-loss";
import {
  tableBreakdown,
  tableBreakdownQueries,
} from "@metrics-book/charts/table-breakdown";
import type { EntityRead } from "./page-export-conditions.js";
import type { OwnAsk, PageAsk, ScalarAsk } from "./page-plan.js";
import type { PageAnswer } from "./pages.js";
import { priorityGate } from "./priority-gate.js";
import { ServiceError } from "./service-error.js";

// A page's blocks as the asks the planner merges
// (docs/specs/2026-12-02-page-query-planner.md, D1 and D2): each block asks
// for what it reads today, through the same builders the browser uses.

export type MetricRef = {
  dataset: string;
  metric: string;
  /** What a page limits the metric to; absent for the whole metric. */
  where?: readonly FigureFilter[];
};

/** A catalog metric a guide block may list, with the tags it selects by. */
export type ListedMetric = MetricRef & {
  /** The metric's area: the first part of its domain, empty without one. */
  area: string;
  tier: string | null;
  tags: readonly string[];
};

/** What the asks need from the catalog, each read as the reader may see it. */
export type PageLookups = {
  /** The metric's values date field, null when it has none. */
  date(ref: MetricRef): Promise<string | null>;
  /** The terms of the sum the metric heads, for an equation block. */
  terms(ref: MetricRef): Promise<MetricRef[]>;
  /** Every dataset the reader may describe, for a table that names none. */
  datasets(): Promise<string[]>;
  schema(dataset: string): Promise<TableSchema>;
  /** The catalog's metrics the reader may see, for the guide blocks that list them. */
  metrics(): Promise<ListedMetric[]>;
  /**
   * The refusal of a metric no aggregate of which may reach the reader
   * (`withheldMetric`), or null. The read leaves such a metric out of its
   * queries; absent, nothing is withheld.
   */
  withheld?: (ref: MetricRef) => Promise<ServiceError | null>;
};

export type PageReadContext = {
  sections: readonly {
    blocks: readonly Readonly<
      Record<string, Readonly<Record<string, unknown>>>
    >[];
  }[];
  /** The page's applied filters: its period, comparison and dimension filters. */
  filters: PeriodFilters & { input: QueryInput };
  /** The ranges a guide figure reads (`figureRanges`). */
  figures: (ref: MetricRef) => {
    range: Range;
    comparison: Range | null;
    whole?: Range | undefined;
  };
  parameter: {
    dimension: string;
    value: string;
    choices?: { dataset: string; label: string | null };
  } | null;
  kind?: string;
  /** What an entity page shows under its title (`headerOf`). */
  header?: PageHeader;
  /** A separate, period-bound read supplies Markdown's entity details. */
  skipHeader?: boolean;
  anonymous: boolean;
  /** An export's read: every query carries all of the export's filters. */
  exported?: boolean;
  /** The project's areas, for a metrics block's reading order. */
  areas?: readonly { name: string }[];
  /** The page's record types the reader may see, whose keys a table's rows may carry. */
  recordTypes?: readonly { entity?: string; key?: string }[];
  /** Answers the series of the trend metrics no read plans too, in `closed`. */
  closedTrends?: boolean;
};

/** A part the read answers with a refusal without running a query. */
export type RefusedPart = {
  block: string;
  part: string;
  priority: number;
  error: ServiceError;
  /** The part's metric is withheld from this reader: the read asked for none of it. */
  withheld?: true;
};

/**
 * A query no read of the page runs: the browser sends it when a reader opens
 * the first row of a table that folds out.
 */
export type OpenAsk = {
  block: string;
  part: string;
  dataset: string;
  aql: string;
  input: QueryInput;
};

/** A refusal as a part's line carries it: its status, code and why. */
export const partRefusal = (error: ServiceError) => ({
  status: error.status,
  code: error.code,
  message: error.message,
  ...(error.field !== null && { field: error.field }),
  ...(error.value !== null && { value: error.value }),
  ...(error.rule !== null && { rule: error.rule }),
  ...(error.suggestion !== null && { suggestion: error.suggestion }),
  // Redacted when the query service built it (semantic/engine-errors.ts).
  ...(error.detail !== undefined && { detail: error.detail }),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const refOf = (value: unknown): MetricRef | undefined => {
  const figure = figureOf(value);
  return figure !== null && isRecord(value) && typeof value.dataset === "string"
    ? {
        metric: figure.metric,
        dataset: value.dataset,
        ...(figure.where && { where: figure.where }),
      }
    : undefined;
};
const refsOf = (value: unknown): MetricRef[] =>
  Array.isArray(value) ? value.flatMap((each) => refOf(each) ?? []) : [];
const tag = (metric: ListedMetric, family: string) =>
  metric.tags
    .find((value) => value.startsWith(`${family}:`))
    ?.slice(family.length + 1);
const buildingBlock = (metric: ListedMetric) =>
  tag(metric, "role") === "building_block";

/** The catalog tree's metrics, as the guide blocks that list them select them. */
export const listedMetricsOf = (
  domains: readonly {
    name: string | null;
    metrics: readonly {
      dataset: string;
      name: string;
      tier: string | null;
      tags?: readonly string[] | null;
    }[];
  }[],
): ListedMetric[] =>
  domains.flatMap(({ name, metrics }) =>
    metrics.map((each) => ({
      dataset: each.dataset,
      metric: each.name,
      area: (name ?? "").split(".").find(Boolean) ?? "",
      tier: each.tier,
      tags: each.tags ?? [],
    })),
  );

/**
 * The metrics whose values an `areas` or a `metrics` block draws: an area
 * card's headlines, or every metric of the block's area, also those behind
 * "Show all". The page's read and an export's scope both ask here, so an
 * export pins exactly what its lists read.
 */
export function listedFigures(
  kind: "areas" | "metrics",
  inputs: Readonly<Record<string, unknown>>,
  listed: readonly ListedMetric[],
): ListedMetric[] {
  // A script gets the catalog tree, never a figure value.
  if (drawnByScript(inputs)) return [];
  const metrics = listed.filter((metric) => !buildingBlock(metric));
  if (kind === "metrics")
    return metrics.filter(
      (metric) =>
        metric.area === inputs.area && !metric.metric.startsWith("plan_"),
    );
  const names = [...new Set(metrics.map((metric) => metric.area))].filter(
    (name) =>
      name !== "" &&
      (!Array.isArray(inputs.areas) || inputs.areas.includes(name)),
  );
  return names.flatMap((name) =>
    metrics.filter(
      (metric) =>
        metric.area === name &&
        metric.tier === "north_star" &&
        tag(metric, "importance") === "critical",
    ),
  );
}

/**
 * What an entity page says of its entity, as whole queries: the name, status,
 * facts and picture at its top, and what its printed statement writes. They hold no
 * measure and no date, and each carries the entity's filter, so a file says
 * them of an entity with no row in the page's period, as the screen does. The
 * header ignores the page's other filters and a statement keeps them, each as
 * on screen.
 */
export function entityReads(
  page: Parameters<typeof headerOf>[0] & Pick<PageAnswer, "sections">,
  entity: EntityRead["filters"][number] | null,
  filters: EntityRead["filters"],
): EntityRead[] {
  if (entity === null || page.parameter == null) return [];
  const header = headerOf(page);
  return [
    ...(header === undefined
      ? []
      : [
          {
            dataset: header.dataset,
            aql: headerQuery(
              entity.field,
              headerLabel(header, page.parameter),
              headerDimensions(header),
            ).aql,
            filters: [entity],
          },
          ...(header.image === undefined
            ? []
            : [
                {
                  dataset: header.dataset,
                  aql: headerQuery(entity.field, null, [header.image]).aql,
                  filters: [entity],
                },
              ]),
        ]),
    ...page.sections.flatMap(({ blocks }) =>
      blocks.flatMap(({ statement }) => {
        if (statement === undefined) return [];
        const { label, dataset, facts } = statement as Record<string, unknown>;
        if (!statementLabel(label) || typeof dataset !== "string") return [];
        return [
          {
            dataset,
            aql: statementQuery(label, facts).aql,
            filters: [...filters, entity],
          },
        ];
      }),
    ),
  ];
}

/**
 * How many of one plan's catalog reads (a metric's latest date, a table's
 * schema) run at once: as many as four block lanes held before the plan
 * looked ahead, so the catalog's shared snapshot slots stay free for others.
 */
export const PAGE_ASK_LOOKUPS = 4;

/** The dimension filters with the page's entity as one more, as `scopedInput` builds them in the browser. */
export function scopedInput(
  input: QueryInput,
  parameter: PageReadContext["parameter"],
): QueryInput {
  if (parameter === null) return input;
  return {
    ...input,
    filters: [
      ...input.filters,
      { field: parameter.dimension, operator: "is", values: [parameter.value] },
    ],
  };
}

/**
 * Every query-backed part of a page that the page's first render reads, top
 * of the page first. Blocks that read nothing through the query service
 * (prose, records, alerts, bridge, drivers, custom, glossary, naming, metric
 * lists and cards) ask nothing. Nor do the parts the browser reads on its
 * own: a trend tab other than the first, a guide block's figures when a
 * script draws it, and a table whose record key changes its query.
 *
 * `closed` holds the series of those other trend metrics when the context
 * asks for them, each as the browser sends it once a reader picks the metric.
 * A metric the catalog refuses, or one without a date, is left out: its
 * reader gets the refusal.
 *
 * `opens` holds what a table's first opened row asks for, in no read.
 */
export async function pageAsks(
  context: PageReadContext,
  lookups: PageLookups,
  only?: ReadonlySet<string>,
): Promise<{
  asks: PageAsk[];
  refused: RefusedPart[];
  closed: OwnAsk[];
  opens: OpenAsk[];
}> {
  const input = scopedInput(context.filters.input, context.parameter);
  // The plan's date and schema reads share PAGE_ASK_LOOKUPS places, in the
  // order they are asked, so one page holds no more of the catalog's shared
  // snapshot slots however many blocks or terms it has.
  const lookup = priorityGate(PAGE_ASK_LOOKUPS);
  let asked = 0;
  const dates = new Map<string, Promise<string | null>>();
  const dateOf = (ref: MetricRef) => {
    const key = `${ref.dataset}.${ref.metric}`;
    let date = dates.get(key);
    if (date === undefined) {
      date = lookup(asked++)(() => lookups.date(ref));
      dates.set(key, date);
    }
    return date;
  };
  // All tables in this plan share the same reader and their schema lookups.
  const schemas = new Map<string, Promise<TableSchema>>();
  const schemaOf = (dataset: string) => {
    let schema = schemas.get(dataset);
    if (schema === undefined) {
      schema = lookup(asked++)(() => lookups.schema(dataset));
      schemas.set(dataset, schema);
    }
    return schema;
  };
  // Whether each metric is withheld from this reader, asked once a metric.
  const refusals = new Map<string, Promise<ServiceError | null>>();
  const withheld = new WeakSet<ServiceError>();
  const withheldOf = (ref: MetricRef) => {
    const key = `${ref.dataset}.${ref.metric}`;
    let refusal = refusals.get(key);
    if (refusal === undefined) {
      const ask = lookups.withheld;
      refusal =
        ask === undefined
          ? Promise.resolve(null)
          : lookup(asked++)(() => ask(ref)).then((error) => {
              if (error !== null) withheld.add(error);
              return error;
            });
      refusals.set(key, refusal);
    }
    return refusal;
  };
  /**
   * The metric's date, as `dateOf`, or its refusal when the metric is
   * withheld from this reader: each block's per-metric gate, so a withheld
   * metric's parts are refused alone and no query asks for it. The catalog's
   * own refusal comes first.
   */
  const metricDate = async (ref: MetricRef) => {
    const [date, refusal] = await Promise.all([dateOf(ref), withheldOf(ref)]);
    if (refusal !== null) throw refusal;
    return date;
  };
  let listed: Promise<ListedMetric[]> | undefined;
  const listedMetrics = () => (listed ??= lookups.metrics());
  /**
   * Starts the date lookups a loop then awaits one by one, so each metric's
   * catalog read overlaps the others rather than waiting for the last. A
   * failed lookup is the loop's to refuse, in its order.
   */
  const lookAhead = async (refs: readonly MetricRef[]) => {
    await Promise.allSettled(refs.map(metricDate));
  };

  const header = context.skipHeader ? undefined : headerOf(context);
  const blocks = [
    // The top of the page: read before every block below it.
    ...(header === undefined
      ? []
      : [{ entry: { header }, block: "header" satisfies typeof HEADER_BLOCK }]),
    ...context.sections.flatMap((section, sectionIndex) =>
      section.blocks.map((entry, blockIndex) => ({
        entry,
        block: `${String(sectionIndex)}.${String(blockIndex)}`,
      })),
    ),
  ]
    .map((block, priority) => ({ ...block, priority }))
    .filter(({ block }) => only === undefined || only.has(block));
  const last = (blocks.at(-1)?.priority ?? 0) + 1;
  const result = {
    asks: [] as PageAsk[],
    refused: [] as RefusedPart[],
    closed: [] as OwnAsk[],
    opens: [] as OpenAsk[],
  };
  const planBlock = async ({ entry, ...at }: (typeof blocks)[number]) => {
    const asks: PageAsk[] = [];
    const refused: RefusedPart[] = [];
    const closed: OwnAsk[] = [];
    const opens: OpenAsk[] = [];
    for (const [kind, inputs] of Object.entries(entry)) {
      try {
        await blockAsks(kind, inputs, at, asks, refused, closed, opens);
      } catch (error) {
        if (!(error instanceof RefusedAsk)) throw error;
        refused.push({ ...at, part: error.part, error: error.cause });
      }
    }
    return { asks, refused, closed, opens };
  };
  // Bound simultaneous catalog reads: at most `width` blocks plan at once,
  // and a lane takes the next block as soon as its last one settles, so a
  // slow lookup holds back only its own lane. Each block's output is merged
  // in page order, even when a lower block's lookup finishes first.
  const width = 4;
  const settled: PromiseSettledResult<Awaited<ReturnType<typeof planBlock>>>[] =
    [];
  let next = 0;
  const lane = async () => {
    while (next < blocks.length) {
      const at = next++;
      const block = blocks[at];
      if (block === undefined) return;
      settled[at] = await planBlock(block).then(
        (value) => ({ status: "fulfilled", value }) as const,
        (reason: unknown) => ({ status: "rejected", reason }) as const,
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(width, blocks.length) }, () => lane()),
  );
  for (const block of settled) {
    if (block.status === "rejected") throw block.reason;
    result.asks.push(...block.value.asks);
    result.refused.push(
      ...block.value.refused.map((part) =>
        withheld.has(part.error) ? { ...part, withheld: true as const } : part,
      ),
    );
    result.closed.push(...block.value.closed);
    result.opens.push(...block.value.opens);
  }
  return result;

  async function blockAsks(
    kind: string,
    inputs: Readonly<Record<string, unknown>>,
    at: { block: string; priority: number },
    asks: PageAsk[],
    refused: RefusedPart[],
    closed: OwnAsk[],
    opens: OpenAsk[],
  ) {
    // The block's own days: a source of its metrics may be behind the page's.
    const filters = filtersOfBlock(kind, inputs, context.filters);
    const { range, comparison } = filters;
    const scalar = (
      part: string,
      ref: MetricRef,
      date: string,
      over: Range,
    ): ScalarAsk => ({
      ...at,
      kind: "scalar",
      part,
      dataset: ref.dataset,
      date,
      metric: figureAql(ref),
      range: over,
      input,
    });
    const scriptReadsCsv =
      (kind === "table" || kind === "map" || kind === "pivot") &&
      drawnByScript(inputs);
    const own = (
      part: string,
      ask: Omit<OwnAsk, keyof typeof at | "kind" | "part" | "input">,
    ): OwnAsk => ({
      ...at,
      kind: "own",
      part,
      input,
      ...ask,
      ...(scriptReadsCsv && { requiresStoredResult: true }),
    });
    const series = (
      part: string,
      ref: MetricRef,
      date: string,
      over: Range,
      grain: Grain,
    ) =>
      own(part, {
        dataset: ref.dataset,
        aql: seriesAql(figureAql(ref), date, over, grain),
        series: { metric: figureAql(ref), date, range: over, grain },
        limit: 1000,
        page_size: 1000,
      });
    /**
     * The metric's date, or null with its part refused alone when the metric
     * is withheld: the block's other metrics still read. Any other refusal
     * ends the block, as before.
     */
    const shownDate = async (part: string, ref: MetricRef) => {
      try {
        return await refusing(part, metricDate(ref));
      } catch (error) {
        if (!(error instanceof RefusedAsk) || !withheld.has(error.cause))
          throw error;
        refused.push({ ...at, part: error.part, error: error.cause });
        return null;
      }
    };
    /**
     * A guide figure: the metric over the figure period and its comparison.
     * An equation's figures all end on its `root`'s day, so they add up.
     */
    async function figure(ref: MetricRef, root = ref) {
      const name = partNames.figure(ref);
      const current = partNames.period(name, "current");
      const date = await shownDate(current, ref);
      if (date === null) return;
      const figures = context.figures(root);
      asks.push(scalar(current, ref, date, figures.range));
      if (figures.comparison !== null)
        asks.push(
          scalar(
            partNames.period(name, "comparison"),
            ref,
            date,
            figures.comparison,
          ),
        );
      if (figures.whole !== undefined)
        asks.push(
          scalar(partNames.period(name, "whole"), ref, date, figures.whole),
        );
    }

    /**
     * A profit and loss statement: each line's total over the period, and over
     * the comparison when the page compares, as scalars the planner merges with
     * the rest of their dataset; and one query per dataset and date field for
     * the period's columns. A line's refusal is its own part, and a group's
     * columns are their own query; the reader decides how a refused part
     * shows.
     */
    async function statementAsks() {
      const lines = statementLines(inputs);
      await lookAhead(lines.flatMap((line) => line.ref ?? []));
      const dates: (string | null)[] = [];
      for (const line of lines) {
        dates[line.index] = null;
        if (line.ref === null) continue;
        const current = statementParts.total(line.index, "current");
        try {
          dates[line.index] = await refusing(current, metricDate(line.ref));
        } catch (error) {
          if (!(error instanceof RefusedAsk)) throw error;
          refused.push({ ...at, part: error.part, error: error.cause });
          continue;
        }
        const date = dates[line.index];
        if (date === null || date === undefined) continue;
        asks.push(scalar(current, line.ref, date, range));
        if (statementCompares(inputs) && comparison !== null)
          asks.push(
            scalar(
              statementParts.total(line.index, "comparison"),
              line.ref,
              date,
              comparison,
            ),
          );
        if (statementCompares(inputs) && filters.whole !== undefined)
          asks.push(
            scalar(
              statementParts.total(line.index, "whole"),
              line.ref,
              date,
              filters.whole,
            ),
          );
      }
      const grain = statementGrain(inputs);
      for (const group of statementGroups(
        lines,
        (index) => dates[index] ?? null,
      )) {
        const metrics = group.lines.flatMap(
          (index) => lines[index]?.ref?.metric ?? [],
        );
        asks.push(
          own(statementParts.columns(group.index), {
            dataset: group.dataset,
            aql: statementColumnsAql(metrics, group.date, range, grain),
            limit: 1000,
            page_size: 1000,
          }),
        );
      }
    }

    if (kind === "kpi_tiles") {
      for (const [index, ref] of refsOf(inputs.metrics).entries()) {
        const name = partNames.tile(index);
        const part = (period: PartPeriod) => partNames.period(name, period);
        if (tilesUndated(inputs)) {
          // Every date, so no comparison and no sparkline: a withheld
          // metric's part is still refused alone (`shownDate`).
          const before = refused.length;
          await shownDate(part("current"), ref);
          if (refused.length === before)
            asks.push(
              own(part("current"), {
                dataset: ref.dataset,
                aql: undatedScalarAql(figureAql(ref)),
              }),
            );
          continue;
        }
        const date = await shownDate(part("current"), ref);
        if (date === null) continue;
        const tile = filtersFor(filters, [metricKey(ref)]);
        asks.push(scalar(part("current"), ref, date, tile.range));
        if (tile.comparison !== null)
          asks.push(scalar(part("comparison"), ref, date, tile.comparison));
        if (tile.whole !== undefined)
          asks.push(scalar(part("whole"), ref, date, tile.whole));
        if (inputs.sparkline !== true) continue;
        // The weeks a period that is over holds whole (`sparkRanges`).
        const weeks = sparkRanges(tile);
        asks.push(series(part("spark"), ref, date, weeks.range, "week"));
        if (weeks.comparison !== null)
          asks.push({
            ...series(
              part("previous_spark"),
              ref,
              date,
              weeks.comparison,
              "week",
            ),
            ...(typeof inputs.draw !== "string" && { onKpiInspection: true }),
          });
      }
    } else if (kind === "waterfall") {
      const spec = waterfallOf(inputs);
      if (!spec) return;
      const ranges = waterfallRanges(spec, filters);
      if (!ranges) return;
      await lookAhead(waterfallRefs(spec));
      for (const { part, ref, range } of waterfallRequests(spec, ranges)) {
        try {
          const date = await refusing(part, metricDate(ref));
          if (date === null) {
            refused.push({
              ...at,
              part,
              error: new ServiceError(
                400,
                "metric_values.not_offered",
                "A waterfall metric needs a date field.",
                undefined,
                {
                  field: ref.metric,
                  suggestion: "Configure a date in semantic/metric_values.yml.",
                },
              ),
            });
          } else {
            asks.push(scalar(part, ref, date, range));
          }
        } catch (error) {
          if (!(error instanceof RefusedAsk)) throw error;
          refused.push({ ...at, part, error: error.cause });
        }
      }
    } else if (kind === "trend") {
      const trend = trendRanges(inputs, filters);
      for (const [index, ref] of refsOf(inputs.metrics).entries()) {
        const open = trendTabPlanned(inputs, index);
        if (!open && context.closedTrends !== true) continue;
        const name = partNames.trend(index);
        // A tab's refusal is its own; the trend's other tabs still read.
        let date: string | null;
        try {
          date = await refusing(
            partNames.period(name, "current"),
            metricDate(ref),
          );
        } catch (error) {
          if (!(error instanceof RefusedAsk)) throw error;
          if (open)
            refused.push({ ...at, part: error.part, error: error.cause });
          continue;
        }
        if (date === null) {
          if (!open) continue;
          refused.push({
            ...at,
            part: partNames.period(name, "current"),
            error: new ServiceError(
              400,
              "metric_values.not_offered",
              `Add datasets.${ref.dataset}.date in semantic/metric_values.yml to draw this trend.`,
              undefined,
              {
                field: `datasets.${ref.dataset}.date`,
                rule: "A trend needs a date field",
                suggestion: `Add datasets.${ref.dataset}.date in semantic/metric_values.yml`,
              },
            ),
          });
          continue;
        }
        const into = open ? asks : closed;
        into.push(
          series(
            partNames.period(name, "current"),
            ref,
            date,
            trend.range,
            trend.grain,
          ),
        );
        if (inputs.compare !== false && trend.comparison !== null)
          into.push(
            series(
              partNames.period(name, "comparison"),
              ref,
              date,
              trend.comparison,
              trend.grain,
            ),
          );
      }
    } else if (kind === "notice") {
      const ref = refOf(inputs.metric);
      if (ref === undefined) return;
      const part = partNames.period(partNames.notice, "current");
      const date = await shownDate(part, ref);
      if (date !== null) asks.push(scalar(part, ref, date, range));
    } else if (kind === "table") {
      const planned = await refusing(
        partNames.table,
        tableAsks(inputs, filters),
      );
      for (const { part, ...ask } of planned.asks) asks.push(own(part, ask));
      opens.push(
        ...planned.opens.map(({ part, dataset, aql }) => ({
          block: at.block,
          part,
          dataset,
          aql,
          input,
        })),
      );
    } else if (kind === "map") {
      // The heat layer is refused alone, so the points still read without it.
      const heat = await heatAsk(inputs, filters);
      for (const { part, ...ask } of await mapAsks(inputs, filters))
        asks.push(own(part, ask));
      if (heat !== null && "error" in heat)
        refused.push({ ...at, part: heat.part, error: heat.error });
      else if (heat !== null) {
        const { part, ...ask } = heat;
        asks.push(own(part, ask));
      }
    } else if (kind === "pivot") {
      let planned;
      try {
        planned = await pivotAsks(inputs, filters);
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        // Every part the block reads is refused, not only its cells.
        for (const part of pivotParts(
          pivotOf(inputs) ?? { totals: inputs.totals === true },
        ))
          refused.push({ ...at, part: partNames.pivot(0, part), error });
        return;
      }
      for (const { part, error } of planned.refused)
        refused.push({ ...at, part, error });
      for (const { part, ask } of planned.parts) asks.push(own(part, ask));
    } else if (kind === "profit_and_loss") {
      await statementAsks();
    } else if (at.block === HEADER_BLOCK) {
      if (header === undefined || context.parameter === null) return;
      const { parameter } = context;
      // The entity's own facts: the page's filters do not narrow them.
      const ofEntity = {
        entityRead: true as const,
        ...(context.exported !== true && {
          input: scopedInput(
            { ...context.filters.input, filters: [] },
            parameter,
          ),
        }),
      };
      asks.push({
        ...own(partNames.entity, {
          dataset: header.dataset,
          ...headerQuery(
            parameter.dimension,
            headerLabel(header, parameter),
            headerDimensions(header),
          ),
        }),
        ...ofEntity,
      });
      if (header.image !== undefined)
        asks.push({
          ...own(partNames.entityImage, {
            dataset: header.dataset,
            ...headerQuery(parameter.dimension, null, [header.image]),
            // A second row says there is no one picture.
            limit: 2,
            page_size: 2,
          }),
          ...ofEntity,
          // The page's last read: no number waits for a picture.
          priority: last,
        });
      const measured = header.facts.flatMap((fact) => refOf(fact) ?? []);
      await lookAhead(measured);
      const facts = filtersOfBlock(
        "kpi_tiles",
        { metrics: header.facts },
        context.filters,
      );
      for (const ref of measured) {
        const part = partNames.period(partNames.figure(ref), "current");
        const date = await shownDate(part, ref);
        // Each fact has its own days, as a tile: one set against a plan ends
        // on the last complete day.
        const own = filtersFor(facts, [metricKey(ref)]).range;
        if (date !== null) asks.push(scalar(part, ref, date, own));
      }
    } else if (kind === "statement") {
      const { label, dataset } = inputs;
      if (label === undefined || context.parameter === null) return;
      if (!statementLabel(label) || typeof dataset !== "string")
        throw new RefusedAsk(
          partNames.statement,
          new ServiceError(
            400,
            "invalid_query",
            "The statement label needs a declared entity dimension and dataset.",
            undefined,
            {
              field: "label",
              rule: "A statement label is model.field, with a dataset.",
              suggestion:
                "Name the entity's display dimension and its dataset.",
            },
          ),
        );
      asks.push(
        own(partNames.statement, {
          dataset,
          ...statementQuery(label, inputs.facts),
          entityRead: true,
        }),
      );
    } else if (
      drawnByScript(inputs) &&
      (kind === "equation" || kind === "areas" || kind === "metrics")
    ) {
      // The script gets the metric's definition and the catalog tree, never
      // a figure value, so a drawn guide block reads no figures.
      return;
    } else if (kind === "equation") {
      const root = refOf(inputs.metric);
      if (root === undefined) return;
      const terms = await refusing(
        partNames.period(partNames.figure(root), "current"),
        lookups.terms(root),
      );
      await lookAhead([...terms, root]);
      for (const ref of [...terms, root]) await figure(ref, root);
    } else if (kind === "areas" || kind === "metrics") {
      // Those behind "Show all" too: they merge into the same scalar
      // queries, so the click reads nothing.
      const shown = listedFigures(
        kind,
        inputs,
        await refusing(partNames.figures, listedMetrics()),
      );
      await lookAhead(shown);
      for (const metric of shown) await figure(metric);
    }
  }

  /**
   * A map's first metric over the page's period, and over its comparison when
   * the map compares and the page does. Another metric reads in the browser
   * once picked. A metric without a values date reads without a period, and
   * so has no comparison to read.
   */
  async function mapAsks(
    inputs: Readonly<Record<string, unknown>>,
    { range, comparison, whole }: PageReadContext["filters"],
  ) {
    const planned = [];
    for (const [index, ref] of refsOf(inputs.metrics).entries()) {
      if (!mapMetricPlanned(index)) continue;
      const name = partNames.map(index);
      const date = await refusing(
        partNames.period(name, "current"),
        dateOf(ref),
      );
      const periods = [
        { period: "current" as const, over: range },
        ...(inputs.compare === true && comparison !== null && date !== null
          ? [
              { period: "comparison" as const, over: comparison },
              ...(whole === undefined
                ? []
                : [{ period: "whole" as const, over: whole }]),
            ]
          : []),
      ];
      for (const { period, over } of periods) {
        const built = mapQuery(inputs, ref.metric, {
          date,
          range: over,
          anonymous: context.anonymous,
        });
        if (built === null) continue;
        planned.push({
          part: partNames.period(name, period),
          dataset: mapDataset(inputs, ref),
          aql: built.aql,
          limit: built.limit,
          page_size: built.page_size,
        });
      }
    }
    return planned;
  }

  /**
   * A map's heat layer over the page's period: one more query, on the heat's
   * own dataset, whatever metric the points show. A script draws the points
   * alone, so a drawn map plans none. Its metric's refusal, a withheld
   * metric's included, refuses the heat alone.
   */
  async function heatAsk(
    inputs: Readonly<Record<string, unknown>>,
    { range }: PageReadContext["filters"],
  ): Promise<
    | { part: string; error: ServiceError }
    | {
        part: string;
        dataset: string;
        aql: string;
        limit: number;
        page_size: number;
      }
    | null
  > {
    const heat = mapHeatOf(inputs);
    if (heat === null || drawnByScript(inputs)) return null;
    const part = partNames.period(partNames.mapHeat, "current");
    let date: string | null;
    try {
      date = await metricDate(heat.metric);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      return { part, error };
    }
    const built = mapHeatQuery(heat, {
      date,
      range,
      anonymous: context.anonymous,
    });
    if (built === null) return null;
    return {
      part,
      dataset: heat.dataset,
      aql: built.aql,
      limit: built.limit,
      page_size: built.page_size,
    };
  }

  /**
   * A table's queries. Its rows come from the dataset it names, else the
   * first that holds all it reads, else the first that holds its rows, as the
   * browser finds it, passing over a dataset whose schema cannot be read.
   * Each other dataset its metric columns name is one query more, and so is
   * each dataset's Total row with `totals: true`. A column that shows its
   * change adds its dataset's comparison period, rows and Total alike. A Total of the shown rows
   * (`totals: rows`) needs their keys, so the browser reads it after the rows
   * and it is planned here not at all. None when the browser reads the table
   * itself.
   */
  async function tableAsks(
    inputs: Readonly<Record<string, unknown>>,
    filters: PageReadContext["filters"],
  ) {
    const named = tableDataset(inputs);
    const all = named === undefined ? await lookups.datasets() : [named];
    const filterFields = input.filters.map((filter) => filter.field);
    const names =
      named === undefined
        ? await tableDatasetOrder(inputs, all, schemaOf, filterFields)
        : all;
    for (const dataset of names) {
      // An unnamed table passes over only a dataset the reader may not see.
      const schema =
        named === undefined
          ? await schemaOf(dataset).catch((error: unknown) => {
              passOverHidden(error);
              return undefined;
            })
          : await schemaOf(dataset);
      if (schema === undefined) continue;
      const options = {
        entity: context.parameter !== null,
        anonymous: context.anonymous,
        range: filters.range,
      };
      if (tableQuery(inputs, schema, { ...options, date: null }) === null)
        continue;
      // A metric column withheld from this reader is left out of every query
      // the table sends, and its layout names it, so its cells show empty.
      const left = (
        await Promise.all(
          tableParts(inputs, dataset).flatMap(({ dataset, metrics }) =>
            metrics.map(async (name) => {
              const error = await withheldOf({
                dataset,
                metric: figureMetric(name),
              });
              return error === null
                ? []
                : [{ dataset, name, error: partRefusal(error) }];
            }),
          ),
        )
      ).flat();
      const open = tableWithout(
        inputs,
        [...left, ...tableWaiting(inputs, filters, dataset)],
        dataset,
      );
      const parts = tableParts(open, dataset);
      // A dataset's period is its first metric's date, withheld or not, so
      // every reader's rows and columns cover the same days.
      const dated = new Map(
        tableParts(inputs, dataset).map(({ dataset, dated }) => [
          dataset,
          dated,
        ]),
      );
      const dates = await Promise.all(
        parts.map(({ dataset }) => {
          const metric = dated.get(dataset);
          return metric === undefined
            ? Promise.resolve(null)
            : dateOf({ dataset, metric: figureMetric(metric) });
        }),
      );
      const date = dates[0] ?? null;
      const built = tableQuery(open, schema, { ...options, date });
      if (built === null) continue;
      const recordKey = tableRecordKey(
        open,
        context.recordTypes,
        context.anonymous,
      );
      const breakdown = tableBreakdown(open);
      const opens =
        breakdown === undefined
          ? []
          : tableBreakdownQueries(
              open,
              breakdown,
              {
                dataset,
                // The key the browser groups its rows by, which a record type sets.
                key:
                  tableQuery(open, schema, { ...options, date, recordKey })
                    ?.key ?? built.key,
                date,
              },
              {
                ...options,
                comparison: filters.comparison,
                whole: filters.whole,
              },
            );
      if (!readPlansTable(open, schema, { ...options, date, recordKey }))
        return { asks: [], opens };
      const main = {
        part: partNames.table as string,
        dataset,
        aql: built.aql,
        tableLayout: {
          dataset,
          key: built.key,
          fields: [...built.aliases, ...built.measures].map(
            ({ name, alias }) => ({ name, alias }),
          ),
          ...(left.length > 0 && { withheld: left }),
        },
        limit: built.limit,
        page_size: built.page_size,
      };
      const others = parts.slice(1).map(({ dataset, metrics }, index) => {
        const { aql, limit, page_size } = tableColumnsQuery(
          built.key,
          metrics,
          { ...options, date: dates[index + 1] ?? null },
        );
        return {
          part: partNames.tableColumns(dataset),
          dataset,
          aql,
          limit,
          page_size,
        };
      });
      const totals =
        inputs.totals === true
          ? parts.flatMap(({ dataset, metrics }, index) =>
              metrics.length === 0
                ? []
                : [
                    {
                      part: partNames.tableTotal(dataset),
                      dataset,
                      aql: tableTotalQuery(metrics, {
                        ...options,
                        date: dates[index] ?? null,
                      }).aql,
                    },
                  ],
            )
          : [];
      const compared = comparedAsks(
        open,
        dataset,
        built.key,
        filters,
        (name) => {
          const at = parts.findIndex((part) => part.dataset === name);
          return dates[at] ?? null;
        },
      );
      return { asks: [main, ...others, ...totals, ...compared], opens };
    }
    throw new ServiceError(
      400,
      "invalid_query",
      "The table's row dimension is hidden (hidden: true) or not in a dataset you may read.",
      undefined,
      {
        field: "rows",
        rule: "A table's rows name a shown dimension of a dataset you may read.",
        suggestion:
          "Name a dimension of the table's metric's dataset that is not hidden, and run mb check.",
      },
    );
  }

  /** What a table's change columns read of the comparison period, when the page compares. */
  function comparedAsks(
    inputs: Readonly<Record<string, unknown>>,
    main: string,
    key: string,
    {
      comparison,
      whole,
    }: Pick<PageReadContext["filters"], "comparison" | "whole">,
    dateOf: (dataset: string) => string | null,
  ) {
    if (comparison === null) return [];
    const periods = [
      {
        range: comparison,
        rows: partNames.tableCompared,
        total: partNames.tableTotalCompared,
      },
      ...(whole === undefined
        ? []
        : [
            {
              range: whole,
              rows: partNames.tableWhole,
              total: partNames.tableTotalWhole,
            },
          ]),
    ];
    return tableComparison(
      inputs,
      main,
      key,
      (dataset) => dateOf(dataset) !== null,
    ).flatMap(({ dataset, metrics, changing, beside }) =>
      periods.flatMap(({ rows, total, ...period }) => {
        const options = { date: dateOf(dataset), ...period };
        const { aql, limit, page_size } = tableColumnsQuery(key, metrics, {
          ...options,
          anonymous: context.anonymous,
          beside,
        });
        const totals = tableTotalQuery(changing, options);
        return [
          {
            part: rows(dataset),
            dataset,
            aql,
            limit,
            page_size,
          },
          ...(inputs.totals === true && changing.length > 0
            ? [
                {
                  part: total(dataset),
                  dataset,
                  aql: totals.aql,
                },
              ]
            : []),
        ];
      }),
    );
  }

  /**
   * A pivot's first metric the reader is not withheld from, the one it opens
   * on: its cells and, with totals on, each total, all on the pivot's one
   * dataset. Its other metrics read in the browser once picked
   * (`pivotMetricPlanned`). Each part of a withheld metric is refused, so
   * the browser opens on the same metric and leaves those out of its picker.
   */
  async function pivotAsks(
    inputs: Readonly<Record<string, unknown>>,
    { range }: PageReadContext["filters"],
  ) {
    const pivot = pivotOf(inputs);
    const dataset = pivot === null ? null : pivotDataset(pivot);
    const first = pivot?.metrics[0];
    if (pivot === null || dataset === null || first === undefined)
      throw new ServiceError(
        400,
        "invalid_query",
        "The pivot needs two model.field dimensions, its metrics and one dataset that holds them.",
        undefined,
        {
          field: "dataset",
          rule: "A pivot reads one dataset holding its rows, columns and metrics.",
          suggestion: "Run mb check and set the pivot's dataset.",
        },
      );
    const errors = await Promise.all(
      pivot.metrics.map(({ metric }) => withheldOf({ dataset, metric })),
    );
    const refused = errors.flatMap((error, index) =>
      error === null
        ? []
        : pivotParts(pivot).map((part) => ({
            part: partNames.pivot(index, part),
            error,
          })),
    );
    const index = errors.indexOf(null);
    const opens = pivot.metrics[index];
    if (opens === undefined) return { parts: [], refused };
    let date;
    try {
      date = await dateOf({ dataset, metric: opens.metric });
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      // The catalog's refusal of the metric it opens on refuses its parts.
      return {
        parts: [],
        refused: [
          ...refused,
          ...pivotParts(pivot).map((part) => ({
            part: partNames.pivot(index, part),
            error,
          })),
        ],
      };
    }
    return {
      refused,
      parts: pivotParts(pivot).map((part) => ({
        part: partNames.pivot(index, part),
        ask: {
          dataset,
          ...pivotQuery(pivot, opens.metric, date, range, part, {
            anonymous: context.anonymous,
          }),
        },
      })),
    };
  }
}

class RefusedAsk extends Error {
  constructor(
    readonly part: string,
    override readonly cause: ServiceError,
  ) {
    super(cause.message);
  }
}

/** The lookup's value, or the part's refusal when the catalog refuses it. */
async function refusing<T>(part: string, value: Promise<T>): Promise<T> {
  try {
    return await value;
  } catch (error) {
    if (error instanceof ServiceError) throw new RefusedAsk(part, error);
    throw error;
  }
}
