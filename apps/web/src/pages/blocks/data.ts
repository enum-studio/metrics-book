import {
  type Figure,
  type Grain,
  figureAql,
  figureFilter,
  partNames,
  type PartPeriod,
  undatedScalarAql,
} from "@metrics-book/charts/page-queries";
import {
  queryOptions,
  skipToken,
  type QueryClient,
} from "@tanstack/react-query";
import { api, ApiError, read } from "../../api/client";
import type { NameOf } from "../value-names";
import {
  metricDefinition,
  metricScalars,
  metricValueData,
  metricRows,
  numberCell,
  runQuery,
  valueData,
  type MetricRef,
  type PageMetricDescriptor,
} from "../data";
import {
  pagePart,
  partKey,
  readKeyed,
  type PartSource,
  type QueryAnswer,
} from "../page-read";
import {
  pairSteps,
  filtersFor,
  metricKey,
  sparkRanges,
  type PageFilters,
  type Range,
} from "../filters";
import type { PageMetricRead, PageViewer } from "../viewer";
import type { Direction } from "../../charts/change";
import { scopedInput, type Parameter } from "./types";

export type Point = { date: string; value: number | null };

type TileDisplay = {
  label: string;
  /** The metric's governed name, where the page gives the figure a label of its own (`figureAbout`). */
  governed?: string;
  format: string | null;
  direction: Direction;
  /** A north-star metric's tile is drawn larger. */
  hero?: boolean;
  /** The metric's tags, which say how its parts are drawn (`breakdownForm`). */
  tags?: readonly string[];
};

/** A `direction:` tag's value (or a book answer's direction) as the direction a verdict reads. */
export function directionOfTag(tag: string | null | undefined): Direction {
  return tag === "higher_is_better"
    ? "higher"
    : tag === "lower_is_better"
      ? "lower"
      : null;
}

/** The direction among a metric's tags, as its catalog entry carries it. */
export const directionOfTags = (tags: readonly string[] | undefined) =>
  directionOfTag(
    tags
      ?.find((each) => each.startsWith("direction:"))
      ?.slice("direction:".length),
  );

/**
 * What a figure under the page's own label measures: the governed metric's
 * name and, when it is limited, its filter in words.
 */
export const figureAbout = (
  name: string,
  figure: Pick<Figure, "where">,
  nameOf?: NameOf,
) => `${[name, figureFilter(figure, nameOf)].filter(Boolean).join(", ")}.`;

export function tileDefinition(
  metric: Pick<PageMetricDescriptor, "label" | "format" | "tags">,
  ref: MetricRef,
): TileDisplay {
  const direction = directionOfTags(metric.tags);
  const name = metric.label ?? ref.metric;
  return {
    label: ref.heading ?? name,
    ...(ref.heading !== undefined && { governed: name }),
    format: metric.format,
    direction,
    hero: metric.tags.includes("tier:north_star"),
    tags: metric.tags,
  };
}

/** A metric's points over a range, one per grain step, through the query service. */
async function metricSeriesData(
  client: QueryClient,
  signal: AbortSignal,
  ref: MetricRef,
  range: Range,
  grain: Grain,
  input: PageFilters["input"],
  reviewedDate?: string | null,
) {
  return seriesData(
    await metricRows(client, signal, ref, range, input, grain, reviewedDate),
  );
}

/** A series answer as a block reads it: one point per grain step; none when the metric has no date field. */
function seriesData(answer: QueryAnswer | null) {
  if (answer === null) return { points: [], columns: [], rows: [] };
  const bucket = answer.result.fields.indexOf("bucket");
  const value = answer.result.fields.indexOf("value");
  const rows: readonly (readonly unknown[])[] = answer.result.records;
  const points = rows.map((row) => {
    const at = row[bucket];
    return {
      date: typeof at === "string" ? at.slice(0, 10) : String(at),
      value: numberCell(row[value]),
    };
  });
  return { points, columns: answer.columns, rows };
}

const scope = (filters: PageFilters, parameter: Parameter) => ({
  input: scopedInput(filters.input, parameter),
  key: [
    filters.range,
    filters.comparison,
    filters.whole,
    filters.input,
    parameter,
  ],
});

/**
 * One of a block's parts from the page read, as the block's own query would
 * answer it; no answer when the metric has no date field, which the read
 * plans no query for either.
 */
const fromPart = (
  client: QueryClient,
  signal: AbortSignal,
  source: PartSource,
  part: PartPeriod,
  date: string | null,
) =>
  date === null
    ? Promise.resolve(null)
    : pagePart(client, source, partNames.period(source.name, part), signal);

/**
 * A tile's totals, comparison and weekly sparkline, with the comparison
 * period's weekly points when the page compares, through the query service;
 * from the page read's parts when `source` names them (`tile:<index>` or a
 * guide figure's `figure:<dataset>.<metric>`).
 */
export const tileQuery = (
  ref: MetricRef,
  page: PageFilters,
  parameter: Parameter,
  sparkline: boolean,
  descriptor?: PageMetricRead,
  source?: PartSource,
  deferComparisonSpark = false,
  /** The block reads without the page's period (`period: false`). */
  undated = false,
) => {
  const filters = filtersFor(page, [metricKey(ref)]);
  return queryOptions({
    ...readKeyed(
      [
        "pages",
        "tile",
        ref,
        scope(filters, parameter).key,
        sparkline,
        ...(deferComparisonSpark ? ["on-inspection"] : []),
        ...(undated ? ["undated"] : []),
        ...(descriptor === undefined ? [] : [descriptor]),
      ],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const { input } = scope(filters, parameter);
      const metric =
        descriptor?.metric ??
        (await metricDefinition(client, ref, descriptor?.viewer));
      const display = tileDefinition(metric, ref);
      if (undated) {
        // Every date: no comparison and no sparkline.
        const value = valueData(
          source === undefined
            ? await runQuery(
                client,
                signal,
                ref.dataset,
                undatedScalarAql(figureAql(ref)),
                input,
              )
            : await pagePart(
                client,
                source,
                partNames.period(source.name, "current"),
                signal,
              ),
        );
        const summary: TileSummary = {
          ...display,
          value: value.value,
          comparison: null,
          spark: [],
          previousSpark: [],
        };
        return {
          ...summary,
          data: { current: value, comparison: null, spark: null },
        };
      }
      const date = metric.values?.date ?? null;
      const scalar = (range: Range, part: PartPeriod) =>
        source === undefined
          ? metricValueData(client, signal, ref, range, input, date)
          : fromPart(client, signal, source, part, date).then(valueData);
      const series = (range: Range, part: PartPeriod) =>
        source === undefined
          ? metricSeriesData(client, signal, ref, range, "week", input, date)
          : fromPart(client, signal, source, part, date).then(seriesData);
      // A period that is over draws the weeks it holds whole (`sparkRanges`).
      const weeks = sparkRanges(filters);
      const [value, comparison, whole, spark, previousSpark] =
        await Promise.all([
          scalar(filters.range, "current"),
          filters.comparison === null
            ? null
            : scalar(filters.comparison, "comparison"),
          filters.whole === undefined ? null : scalar(filters.whole, "whole"),
          sparkline ? series(weeks.range, "spark") : null,
          sparkline && !deferComparisonSpark && weeks.comparison !== null
            ? series(weeks.comparison, "previous_spark")
            : null,
        ]);
      const summary: TileSummary = {
        ...display,
        value: value.value,
        comparison: comparison?.value ?? null,
        ...(whole && { whole: whole.value }),
        ...pairSpark(spark?.points, previousSpark?.points, filters),
      };
      return { ...summary, data: { current: value, comparison, spark } };
    },
  });
};

/** Read exactly the governed weekly series that the eager page planner would run. */
export const comparisonSparkQuery = (source: PartSource) => {
  const part = partNames.period(source.name, "previous_spark");
  const planned = source.read.deferred?.get(partKey(source.block, part));
  return queryOptions({
    queryKey: [
      "pages",
      "tile-comparison-spark",
      source.read.key,
      source.read.generation,
      source.block,
      part,
    ],
    enabled: planned !== undefined,
    staleTime: Infinity,
    retry: false,
    meta: { keep: () => false },
    queryFn:
      planned === undefined
        ? skipToken
        : async ({ signal }) =>
            seriesData(
              await read(api.POST("/api/v1/query", { body: planned, signal })),
            ).points,
  });
};

export type TileSummary = TileDisplay & {
  value: number | null;
  comparison: number | null;
  /**
   * The value over the period's complete days, where the shown one holds more
   * (`PageFilters.whole`). A change is this one's on `comparison` (`changeBase`).
   */
  whole?: number | null;
  spark: Point[];
  /** The comparison of each of the spark's weeks (`pairSpark`); none when the page does not compare. */
  previousSpark?: Point[];
};

/** A tile's weekly line and the comparison of each of its weeks (`pairSteps`). */
export function pairSpark(
  spark: readonly Point[] = [],
  previousSpark: readonly Point[] = [],
  filters: PageFilters,
) {
  const weeks = { grain: "week" as const, ...sparkRanges(filters) };
  const paired = pairSteps(spark, previousSpark, weeks, filters.weekStarts);
  return { spark: paired.current, previousSpark: paired.previous };
}

type TileRead =
  { data: TileSummary; error: null } | { data: undefined; error: unknown };

type DatedTile = {
  index: number;
  ref: MetricRef;
  display: TileDisplay;
  date: string;
};

async function scalarReads(
  client: QueryClient,
  signal: AbortSignal,
  tiles: readonly DatedTile[],
  range: Range,
  input: PageFilters["input"],
): Promise<PromiseSettledResult<number | null>[]> {
  const first = tiles[0];
  if (first !== undefined && tiles.length > 1) {
    try {
      const values = await metricScalars(
        client,
        signal,
        first.ref.dataset,
        tiles.map(({ ref }) => figureAql(ref)),
        first.date,
        range,
        input,
      );
      if (values !== null)
        return values.map((value) => ({ status: "fulfilled", value }));
    } catch (error) {
      signal.throwIfAborted();
      // Retry only an unsupported group. Capacity and transport errors apply
      // to the original request too, and splitting would amplify them.
      if (
        !(error instanceof ApiError) ||
        ![
          "invalid_query",
          "unrelated_dimensions",
          "query_sql_too_large",
          "measures_not_together",
          "measure_counts_two_ways",
          "forbidden",
        ].includes(error.kind)
      )
        return tiles.map(() => ({ status: "rejected", reason: error }));
    }
  }
  return Promise.allSettled(
    tiles.map(
      async ({ ref, date }) =>
        (await metricValueData(client, signal, ref, range, input, date)).value,
    ),
  );
}

export const tileGroupQuery = (
  refs: readonly MetricRef[],
  page: PageFilters,
  parameter: Parameter,
  sparkline: boolean,
  viewer: PageViewer,
  descriptors?: readonly (PageMetricDescriptor | null)[],
  /** The block reads without the page's period (`period: false`). */
  undated = false,
) =>
  queryOptions({
    queryKey: [
      "pages",
      "tile-group",
      refs,
      scope(page, parameter).key,
      page.days?.late,
      page.planned,
      sparkline,
      viewer,
      ...(descriptors === undefined ? [] : [descriptors]),
      ...(undated ? ["undated"] : []),
    ],
    retry: false,
    queryFn: async ({ client, signal }): Promise<TileRead[]> => {
      const { input } = scope(page, parameter);
      const definitions = await Promise.all(
        refs.map((ref, index) =>
          Promise.resolve(
            descriptors?.[index] ?? metricDefinition(client, ref, viewer),
          ).then(
            (value) => ({ status: "fulfilled" as const, ref, value }),
            (error: unknown) => ({ status: "rejected" as const, error }),
          ),
        ),
      );
      signal.throwIfAborted();
      if (undated)
        // Every date, one metric at a time: no comparison and no sparkline.
        return Promise.all(
          definitions.map(async (definition): Promise<TileRead> => {
            if (definition.status === "rejected")
              return { data: undefined, error: definition.error };
            const { ref } = definition;
            try {
              const answer = await runQuery(
                client,
                signal,
                ref.dataset,
                undatedScalarAql(figureAql(ref)),
                input,
              );
              return {
                data: {
                  ...tileDefinition(definition.value, ref),
                  value: valueData(answer).value,
                  comparison: null,
                  spark: [],
                  previousSpark: [],
                },
                error: null,
              };
            } catch (error) {
              signal.throwIfAborted();
              return { data: undefined, error };
            }
          }),
        );
      const groups = new Map<string, DatedTile[]>();
      const cards = definitions.map((definition, index): TileRead => {
        if (definition.status === "rejected")
          return { data: undefined, error: definition.error };
        const { ref } = definition;
        const display = tileDefinition(definition.value, ref);
        const date = definition.value.values?.date;
        if (date) {
          const { through, range } = filtersFor(page, [metricKey(ref)]);
          const key = JSON.stringify([ref.dataset, date, through, range.end]);
          const group = groups.get(key) ?? [];
          group.push({ index, ref, display, date });
          groups.set(key, group);
        }
        return {
          data: {
            ...display,
            value: null,
            comparison: null,
            spark: [],
            previousSpark: [],
          },
          error: null,
        };
      });
      await Promise.all(
        [...groups.values()].map(async (tiles) => {
          // Tiles of one group end on the same days: that is what groups them.
          const filters = filtersFor(
            page,
            tiles.slice(0, 1).map(({ ref }) => metricKey(ref)),
          );
          const series = (range: Range) =>
            Promise.allSettled(
              tiles.map(({ ref, date }) =>
                metricSeriesData(
                  client,
                  signal,
                  ref,
                  range,
                  "week",
                  input,
                  date,
                ),
              ),
            );
          const weeks = sparkRanges(filters);
          const [current, comparison, wholes, sparks, previousSparks] =
            await Promise.all([
              scalarReads(client, signal, tiles, filters.range, input),
              filters.comparison === null
                ? null
                : scalarReads(client, signal, tiles, filters.comparison, input),
              filters.whole === undefined
                ? null
                : scalarReads(client, signal, tiles, filters.whole, input),
              sparkline ? series(weeks.range) : null,
              sparkline && weeks.comparison !== null
                ? series(weeks.comparison)
                : null,
            ]);
          for (const [index, tile] of tiles.entries()) {
            const value = current[index];
            if (value === undefined) throw new Error("Tile value missing");
            const before = comparison?.[index];
            const whole = wholes?.[index];
            const spark = sparks?.[index];
            const previousSpark = previousSparks?.[index];
            const rejected = [value, before, whole, spark, previousSpark].find(
              (result) => result?.status === "rejected",
            );
            if (rejected?.status === "rejected") {
              cards[tile.index] = {
                data: undefined,
                error: rejected.reason as unknown,
              };
              continue;
            }
            cards[tile.index] = {
              data: {
                ...tile.display,
                value: value.status === "fulfilled" ? value.value : null,
                comparison:
                  before?.status === "fulfilled" ? before.value : null,
                ...(whole?.status === "fulfilled" && { whole: whole.value }),
                ...pairSpark(
                  spark?.status === "fulfilled" ? spark.value.points : [],
                  previousSpark?.status === "fulfilled"
                    ? previousSpark.value.points
                    : [],
                  filters,
                ),
              },
              error: null,
            };
          }
        }),
      );
      signal.throwIfAborted();
      return cards;
    },
  });

/** A trend line: the period's points and, when the page compares, the comparison period's. */
export const trendQuery = (
  ref: MetricRef,
  filters: PageFilters,
  parameter: Parameter,
  grain: Grain,
  compare: boolean,
  descriptor?: PageMetricRead,
  /** The page read's `trend:<index>` parts, when the block reads them. */
  source?: PartSource,
) =>
  queryOptions({
    ...readKeyed(
      [
        "pages",
        "trend",
        ref,
        scope(filters, parameter).key,
        grain,
        compare,
        ...(descriptor === undefined ? [] : [descriptor]),
      ],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const { input } = scope(filters, parameter);
      const metric =
        descriptor?.metric ??
        (await metricDefinition(client, ref, descriptor?.viewer));
      const { label, governed, format, direction } = tileDefinition(
        metric,
        ref,
      );
      const date = metric.values?.date ?? null;
      if (date === null)
        throw new ApiError(
          422,
          "metric_values.unavailable",
          `Add datasets.${ref.dataset}.date in semantic/metric_values.yml to draw this trend.`,
          undefined,
          undefined,
          {
            field: `datasets.${ref.dataset}.date`,
            value: null,
            rule: "A trend needs a date field",
            suggestion: `Add datasets.${ref.dataset}.date in semantic/metric_values.yml`,
          },
        );
      const series = (range: Range, part: PartPeriod) =>
        source === undefined
          ? metricSeriesData(client, signal, ref, range, grain, input, date)
          : fromPart(client, signal, source, part, date).then(seriesData);
      const [current, previous] = await Promise.all([
        series(filters.range, "current"),
        compare && filters.comparison !== null
          ? series(filters.comparison, "comparison")
          : null,
      ]);
      const lines = pairSteps(
        current.points,
        previous?.points ?? [],
        { grain, range: filters.range, comparison: filters.comparison },
        filters.weekStarts,
      );
      return {
        label,
        ...(governed !== undefined && { governed }),
        format,
        direction,
        ...lines,
        data: { current, previous },
      };
    },
  });

/** A notice's number: the metric over the period. */
export const noticeQuery = (
  ref: MetricRef,
  filters: PageFilters,
  parameter: Parameter,
  descriptor?: PageMetricRead,
  /** The page read's `notice` part, when the block reads it. */
  source?: PartSource,
) =>
  queryOptions({
    ...readKeyed(
      [
        "pages",
        "notice",
        ref,
        scope(filters, parameter).key,
        ...(descriptor === undefined ? [] : [descriptor]),
      ],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const metric =
        descriptor?.metric ??
        (await metricDefinition(client, ref, descriptor?.viewer));
      const { format } = metric;
      const date = metric.values?.date ?? null;
      const value =
        source === undefined
          ? await metricValueData(
              client,
              signal,
              ref,
              filters.range,
              scope(filters, parameter).input,
              date,
            )
          : valueData(await fromPart(client, signal, source, "current", date));
      return { format, value: value.value, data: value };
    },
  });

/** A note: `date` is where its range starts, `to` its last day (null for one day), `narrow` the dimensions it is limited to. */
export type Annotation = {
  id: string;
  date: string;
  to: string | null;
  narrow: Record<string, string>;
  text: string;
  /** Who wrote the note, as the record states it: the id of the person who signed in. */
  author: string;
  /** Who that is, to show a person; null where the api names nobody. */
  author_name?: string | null | undefined;
  /** Every field the record holds, so an edit starts from them all. */
  fields: Record<string, unknown>;
};

/** The conventional attach record type; a project without it answers 404. */
export const ANNOTATION_TYPE = "annotation";

export function trendAnnotations(
  ref: MetricRef,
  inputs: Readonly<Record<string, unknown>>,
) {
  return (
    inputs.annotations !== false &&
    (!Array.isArray(inputs.annotation_metrics) ||
      inputs.annotation_metrics.includes(ref.metric))
  );
}

export const annotationsQuery = (
  ref: MetricRef,
  filters: PageFilters,
  parameter: Parameter,
) =>
  queryOptions({
    queryKey: ["pages", "annotations", ref, scope(filters, parameter).key],
    retry: false,
    queryFn: async (): Promise<Annotation[]> => {
      // The records route accepts one value per dimension. Read each selected
      // combination, then deduplicate notes that apply to more than one line.
      const input = scopedInput(filters.input, parameter);
      const scopes = input.filters.reduce<Record<string, string>[]>(
        (all, filter) =>
          all.flatMap((narrow) =>
            filter.values.map((value) => ({
              ...narrow,
              [`narrow.${filter.field}`]: String(value),
            })),
          ),
        [{}],
      );
      const answers = await Promise.all(
        scopes.map(async (narrow) => {
          try {
            return await read(
              api.GET("/api/v1/records/{type}", {
                params: {
                  path: { type: ANNOTATION_TYPE },
                  query: {
                    metric: ref.metric,
                    from: filters.range.start,
                    to: filters.range.end,
                    // A note on one market shows on the chart that does not filter markets.
                    include_narrower: "true",
                    ...narrow,
                  },
                },
              }),
            );
          } catch (error) {
            if (error instanceof ApiError && error.status === 404)
              return { records: [] };
            throw error;
          }
        }),
      );
      const notes = answers.flatMap(({ records }) =>
        records.flatMap((record) => {
          const text: unknown = record.fields.text;
          return typeof text === "string" && typeof record.from === "string"
            ? [
                {
                  id: record.id,
                  author: record.author,
                  author_name: record.author_name,
                  fields: { ...record.fields },
                  text,
                  date: record.from.slice(0, 10),
                  to:
                    typeof record.to === "string"
                      ? record.to.slice(0, 10)
                      : null,
                  narrow: { ...record.narrow },
                },
              ]
            : [];
        }),
      );
      return [...new Map(notes.map((note) => [note.id, note])).values()];
    },
  });
