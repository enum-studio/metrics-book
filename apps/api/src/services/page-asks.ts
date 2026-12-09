import type {
  Compare,
  QueryInput,
  Range,
} from "@metrics-book/charts/page-filters";
import { trendRanges } from "@metrics-book/charts/page-filters";
import {
  columnsOf,
  drawnByScript,
  partNames,
  readPlansTable,
  scenarioQuery,
  seriesAql,
  statementLabel,
  statementQuery,
  tableQuery,
  tableRecordKey,
  trendTabPlanned,
  type PartPeriod,
  type TableSchema,
} from "@metrics-book/charts/page-queries";
import { ScenarioError, scenarioModel } from "@metrics-book/charts/scenario";
import type { OwnAsk, PageAsk, ScalarAsk } from "./page-plan.js";
import { ServiceError } from "./service-error.js";

// A page's blocks as the asks the planner merges
// (docs/specs/2026-12-02-page-query-planner.md, D1 and D2): each block asks
// for what it reads today, through the same builders the browser uses.

export type MetricRef = { dataset: string; metric: string };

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
};

export type PageReadContext = {
  sections: readonly {
    blocks: readonly Readonly<
      Record<string, Readonly<Record<string, unknown>>>
    >[];
  }[];
  /** The page's applied filters: its period, comparison and dimension filters. */
  filters: {
    range: Range;
    comparison: Range | null;
    compare: Compare;
    input: QueryInput;
    /** The brand's `week_starts`, where a trend's week window starts. */
    weekStarts: string;
  };
  /** The ranges guide figures read (`figureRanges`). */
  figures: { range: Range; comparison: Range | null };
  parameter: { dimension: string; value: string } | null;
  anonymous: boolean;
  /** The project's areas, for a metrics block's reading order. */
  areas?: readonly { name: string }[];
  /** The page's record types the reader may see, whose keys a table's rows may carry. */
  recordTypes?: readonly { entity?: string; key?: string }[];
};

/** A part the read answers with a refusal without running a query. */
export type RefusedPart = {
  block: string;
  part: string;
  priority: number;
  error: ServiceError;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const refOf = (value: unknown): MetricRef | undefined =>
  isRecord(value) &&
  typeof value.metric === "string" &&
  typeof value.dataset === "string"
    ? { metric: value.metric, dataset: value.dataset }
    : undefined;
const refsOf = (value: unknown): MetricRef[] =>
  Array.isArray(value) ? value.flatMap((each) => refOf(each) ?? []) : [];
const tag = (metric: ListedMetric, family: string) =>
  metric.tags
    .find((value) => value.startsWith(`${family}:`))
    ?.slice(family.length + 1);
const buildingBlock = (metric: ListedMetric) =>
  tag(metric, "role") === "building_block";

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
 */
export async function pageAsks(
  context: PageReadContext,
  lookups: PageLookups,
): Promise<{ asks: PageAsk[]; refused: RefusedPart[] }> {
  const asks: PageAsk[] = [];
  const refused: RefusedPart[] = [];
  const input = scopedInput(context.filters.input, context.parameter);
  const { range, comparison } = context.filters;
  const dates = new Map<string, Promise<string | null>>();
  const dateOf = (ref: MetricRef) => {
    const key = `${ref.dataset}.${ref.metric}`;
    let date = dates.get(key);
    if (date === undefined) {
      date = lookups.date(ref);
      dates.set(key, date);
    }
    return date;
  };
  let listed: Promise<ListedMetric[]> | undefined;
  const listedMetrics = () => (listed ??= lookups.metrics());

  let priority = 0;
  for (const [sectionIndex, section] of context.sections.entries())
    for (const [blockIndex, entry] of section.blocks.entries()) {
      const at = {
        block: `${String(sectionIndex)}.${String(blockIndex)}`,
        priority: priority++,
      };
      for (const [kind, inputs] of Object.entries(entry))
        // A refusal belongs to its part; the rest of the page still reads.
        try {
          await blockAsks(kind, inputs, at);
        } catch (error) {
          if (!(error instanceof RefusedAsk)) throw error;
          refused.push({ ...at, part: error.part, error: error.cause });
        }
    }
  return { asks, refused };

  async function blockAsks(
    kind: string,
    inputs: Readonly<Record<string, unknown>>,
    at: { block: string; priority: number },
  ) {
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
      metric: ref.metric,
      range: over,
      input,
    });
    const own = (
      part: string,
      ask: Omit<OwnAsk, keyof typeof at | "kind" | "part" | "input">,
    ): OwnAsk => ({
      ...at,
      kind: "own",
      part,
      input,
      ...ask,
    });
    const series = (
      part: string,
      ref: MetricRef,
      date: string,
      over: Range,
      grain: "day" | "week" | "month",
    ) =>
      own(part, {
        dataset: ref.dataset,
        aql: seriesAql(ref.metric, date, over, grain),
        limit: 1000,
        page_size: 1000,
      });
    /** A guide figure: the metric over the figure period and its comparison. */
    async function figure(ref: MetricRef) {
      const name = partNames.figure(ref);
      const current = partNames.period(name, "current");
      const date = await refusing(current, dateOf(ref));
      if (date === null) return;
      asks.push(scalar(current, ref, date, context.figures.range));
      if (context.figures.comparison !== null)
        asks.push(
          scalar(
            partNames.period(name, "comparison"),
            ref,
            date,
            context.figures.comparison,
          ),
        );
    }

    if (kind === "kpi_tiles") {
      for (const [index, ref] of refsOf(inputs.metrics).entries()) {
        const name = partNames.tile(index);
        const part = (period: PartPeriod) => partNames.period(name, period);
        const date = await refusing(part("current"), dateOf(ref));
        if (date === null) continue;
        asks.push(scalar(part("current"), ref, date, range));
        if (comparison !== null)
          asks.push(scalar(part("comparison"), ref, date, comparison));
        if (inputs.sparkline !== true) continue;
        asks.push(series(part("spark"), ref, date, range, "week"));
        if (comparison !== null)
          asks.push(
            series(part("previous_spark"), ref, date, comparison, "week"),
          );
      }
    } else if (kind === "trend") {
      const trend = trendRanges(inputs, context.filters);
      for (const [index, ref] of refsOf(inputs.metrics).entries()) {
        if (!trendTabPlanned(inputs, index)) continue;
        const name = partNames.trend(index);
        // A tab's refusal is its own; the trend's other tabs still read.
        let date: string | null;
        try {
          date = await refusing(partNames.period(name, "current"), dateOf(ref));
        } catch (error) {
          if (!(error instanceof RefusedAsk)) throw error;
          refused.push({ ...at, part: error.part, error: error.cause });
          continue;
        }
        if (date === null) {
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
        asks.push(
          series(
            partNames.period(name, "current"),
            ref,
            date,
            trend.range,
            trend.grain,
          ),
        );
        if (inputs.compare !== false && trend.comparison !== null)
          asks.push(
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
      const date = await refusing(part, dateOf(ref));
      if (date !== null) asks.push(scalar(part, ref, date, range));
    } else if (kind === "table") {
      const table = await refusing(partNames.table, tableAsk(inputs));
      if (table !== null) asks.push(own(partNames.table, table));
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
        own(partNames.statement, { dataset, ...statementQuery(label) }),
      );
    } else if (kind === "scenario") {
      await scenarioAsks(inputs, at);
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
      for (const ref of [...terms, root]) await figure(ref);
    } else if (kind === "areas") {
      const metrics = (
        await refusing(partNames.figures, listedMetrics())
      ).filter((metric) => !buildingBlock(metric));
      const names = [...new Set(metrics.map((metric) => metric.area))].filter(
        Boolean,
      );
      const selected = names.filter(
        (name) => !Array.isArray(inputs.areas) || inputs.areas.includes(name),
      );
      for (const name of selected)
        for (const metric of metrics)
          if (
            metric.area === name &&
            metric.tier === "north_star" &&
            tag(metric, "importance") === "critical"
          )
            await figure(metric);
    } else if (kind === "metrics") {
      // Every metric the block may show, also those behind "Show all": they
      // merge into the same scalar queries, so the click reads nothing.
      const metrics = await refusing(partNames.figures, listedMetrics());
      for (const metric of metrics)
        if (
          metric.area === inputs.area &&
          !buildingBlock(metric) &&
          !metric.metric.startsWith("plan_")
        )
          await figure(metric);
    }
  }

  /**
   * A scenario's series, its own query on the series dataset, and each
   * metric default as a scalar over the page range, merged with the page's
   * other scalars. A default's refusal is its own; the series still reads.
   */
  async function scenarioAsks(
    inputs: Readonly<Record<string, unknown>>,
    at: { block: string; priority: number },
  ) {
    let model;
    try {
      model = scenarioModel(inputs);
    } catch (error) {
      if (!(error instanceof ScenarioError)) throw error;
      throw new RefusedAsk(
        partNames.scenario,
        new ServiceError(400, "invalid_query", error.message, undefined, {
          field: error.field,
          ...(error.detail
            ? error.detail
            : {
                rule: "A scenario formula reads only names declared above it.",
                suggestion: "Run mb check to see the formula's fix.",
              }),
        }),
      );
    }
    const { series } = model;
    const first = series.metrics[0];
    if (series.dataset === null || first === undefined)
      throw new RefusedAsk(
        partNames.scenario,
        new ServiceError(
          400,
          "invalid_query",
          "The scenario series needs its metrics and the dataset that answers them.",
          undefined,
          {
            field: "series.dataset",
            rule: "One dataset answers a scenario's series.",
            suggestion:
              "Build the page with mb build so its series names its dataset.",
          },
        ),
      );
    for (const entry of model.inputs) {
      if (typeof entry.default === "number") continue;
      const { metric, dataset } = entry.default.metric;
      if (dataset === undefined) continue;
      const ref = { metric, dataset };
      const part = partNames.period(
        partNames.scenarioInput(entry.name),
        "current",
      );
      try {
        const date = await refusing(part, dateOf(ref));
        if (date !== null)
          asks.push({
            ...at,
            kind: "scalar",
            part,
            dataset,
            date,
            metric,
            range,
            input,
          });
      } catch (error) {
        if (!(error instanceof RefusedAsk)) throw error;
        refused.push({ ...at, part: error.part, error: error.cause });
      }
    }
    const date = await refusing(
      partNames.scenario,
      dateOf({ dataset: series.dataset, metric: first.metric }),
    );
    asks.push({
      ...at,
      kind: "own",
      part: partNames.scenario,
      input,
      dataset: series.dataset,
      ...scenarioQuery(
        {
          by: series.by,
          metrics: series.metrics.map((each) => each.metric),
          maxRows: series.maxRows,
        },
        date,
        range,
        { anonymous: context.anonymous },
      ),
    });
  }

  /**
   * A table's own query, on the first dataset that holds its rows, as the
   * browser finds it; null when the browser reads the table itself.
   */
  async function tableAsk(inputs: Readonly<Record<string, unknown>>) {
    const metrics = columnsOf(inputs).filter(
      (column) => column.kind === "metric",
    );
    const first = metrics.at(0);
    const names = first?.dataset ? [first.dataset] : await lookups.datasets();
    for (const dataset of names) {
      const schema = await lookups.schema(dataset);
      const options = {
        entity: context.parameter !== null,
        anonymous: context.anonymous,
        range: context.filters.range,
      };
      if (tableQuery(inputs, schema, { ...options, date: null }) === null)
        continue;
      const date =
        first === undefined
          ? null
          : await dateOf({ dataset, metric: first.name });
      const built = tableQuery(inputs, schema, { ...options, date });
      if (built === null) continue;
      const recordKey = tableRecordKey(
        inputs,
        context.recordTypes,
        context.anonymous,
      );
      if (!readPlansTable(inputs, schema, { ...options, date, recordKey }))
        return null;
      return {
        dataset,
        aql: built.aql,
        limit: built.limit,
        page_size: built.page_size,
      };
    }
    throw new ServiceError(
      400,
      "invalid_query",
      "The table's row dimension is not in an available dataset.",
      undefined,
      {
        field: "rows",
        rule: "A table's rows name a dimension of a dataset you may read.",
        suggestion: "Name a dimension of the table's metric's dataset.",
      },
    );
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
