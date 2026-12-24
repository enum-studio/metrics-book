import { percentFormat } from "@metrics-book/charts";
import { pageCsv, type PageCsv } from "../../page-csv";
import {
  mapDataset,
  mapPointLimit,
  type MapHeat,
  mapPhotosQuery,
  mapQuery as mapAql,
  partNames,
  type MapFields,
} from "@metrics-book/charts/page-queries";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import { resultPage } from "../../../api/result-page";
import type { MapPoint } from "../../../charts/map-layout";
import {
  metricDefinition,
  numberCell,
  pageRead,
  runQuery,
  type MetricRef,
} from "../../data";
import type { PageFilters, Range } from "../../filters";
import {
  pagePart,
  readKeyed,
  type PartSource,
  type QueryAnswer,
} from "../../page-read";
import type { PageMetricRead } from "../../viewer";
import type { Direction } from "../../../charts/change";
import { tileDefinition } from "../data";
import { scopedInput, type Parameter } from "../types";

export type MapPeriod = "current" | "comparison" | "whole";

/** A map's points for one metric over one period, as the block draws them. */
export type MapAnswer = {
  points: MapPoint[];
  /** Points the answer held without a usable latitude or longitude, left off the map. */
  missing: number;
  /** The answer held more points than the map reads for this reader; it keeps the highest. */
  capped: boolean;
  label: string;
  format: string | null;
  /** Whether more or less of the metric is better, which colours a point's change. */
  direction: Direction;
  /** The metric is an amount or a count, so a larger point means more of it; a rate or an average is not. */
  amount: boolean;
  /** The metric has a values date, so the map can read a period and its comparison. */
  dated: boolean;
  csv: PageCsv | null;
  data: { columns: QueryAnswer["columns"]; rows: unknown[][] };
  /**
   * The answer masked a place's latitude or longitude, or its value, for this
   * reader. The points draw as they always have; a heat layer cannot weigh
   * what it shows, so it draws none.
   */
  masked?: boolean;
};

const text = (value: unknown) =>
  value === null || value === undefined
    ? ""
    : typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : JSON.stringify(value);

/** A cell as a finite number, or null for no value, empty text or text that is no number. */
function numberOf(cell: unknown): number | null {
  if (typeof cell === "string" && cell.trim() === "") return null;
  const number = numberCell(cell);
  return number !== null && Number.isFinite(number) ? number : null;
}

/** A metric cell as the map shows it: a number, else text, else no value. */
function valueCell(cell: unknown): MapPoint["value"] {
  if (cell === null || cell === undefined) return null;
  return numberOf(cell) ?? text(cell);
}

/**
 * An answer's points, and whether it masked where they are or what they weigh.
 * The points are the rows as they came, masked or not, as a map without a heat
 * has always drawn them; only a heat layer leaves masked places out.
 */
export function placedPoints(
  fields: MapFields,
  answer: Pick<QueryAnswer, "masked_fields" | "result">,
  rows: readonly (readonly unknown[])[],
): { points: MapPoint[]; missing: number; masked: boolean } {
  const placed = [fields.latitude, fields.longitude, fields.value];
  const masked =
    answer.masked_fields?.some(({ field }) => placed.includes(field)) === true;
  const placedRows = mapPoints(fields, {
    fields: answer.result.fields,
    records: rows,
  });
  return {
    ...placedRows,
    ...(answer.masked_fields?.some(({ field }) => field === fields.key) && {
      points: placedRows.points.map((point) => ({ ...point, keyMasked: true })),
    }),
    masked,
  };
}

/**
 * The answer's rows as points. A row without a latitude in -90..90 or a
 * longitude in -180..180 has no place on the map and is only counted.
 */
export function mapPoints(
  fields: MapFields,
  result: {
    fields: readonly string[];
    records: readonly (readonly unknown[])[];
  },
): { points: MapPoint[]; missing: number } {
  const at = (name: string | undefined) =>
    name === undefined ? -1 : result.fields.indexOf(name);
  const column = {
    key: at(fields.key),
    latitude: at(fields.latitude),
    longitude: at(fields.longitude),
    label: at(fields.label),
    category: at(fields.category),
    value: at(fields.value),
  };
  const points: MapPoint[] = [];
  let missing = 0;
  for (const row of result.records) {
    const latitude = numberOf(row[column.latitude]);
    const longitude = numberOf(row[column.longitude]);
    if (
      latitude === null ||
      longitude === null ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180
    ) {
      missing++;
      continue;
    }
    const key = text(row[column.key]);
    const label = column.label < 0 ? key : text(row[column.label]) || key;
    points.push({
      key,
      label,
      latitude,
      longitude,
      category: column.category < 0 ? null : text(row[column.category]) || null,
      value: valueCell(row[column.value]),
    });
  }
  return { points, missing };
}

/** The `rollup:` tags of a rate, an average or a median: a larger one is not more. */
const COMPARED = ["rollup:ratio", "rollup:average", "rollup:median"];

/** Whether a metric is an amount or a count, which a larger mark may stand for. */
export const amountOf = ({
  format,
  tags,
}: {
  format: string | null;
  tags: readonly string[];
}) => !percentFormat(format) && !tags.some((tag) => COMPARED.includes(tag));

/**
 * One map metric over one period, through the query service; from the page
 * read's `map:<index>` part when `source` names it. A comparison of a metric
 * without a values date reads nothing: there is no period to move.
 */
export const mapQuery = (
  ref: MetricRef,
  inputs: Readonly<Record<string, unknown>>,
  filters: PageFilters,
  parameter: Parameter,
  period: MapPeriod,
  descriptor?: PageMetricRead,
  source?: PartSource,
  /** An anonymous reader gets as many points as a table's rows. */
  anonymous = false,
) =>
  queryOptions({
    ...readKeyed(
      [
        "pages",
        "map",
        ref,
        inputs,
        period,
        anonymous,
        filters.range,
        filters.comparison,
        filters.whole,
        filters.input,
        parameter,
        ...(descriptor === undefined ? [] : [descriptor]),
      ],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }): Promise<MapAnswer> => {
      const metric =
        descriptor?.metric ??
        (await metricDefinition(client, ref, descriptor?.viewer));
      const date = metric.values?.date ?? null;
      const cap = mapPointLimit(anonymous);
      const base = {
        label: ref.heading ?? metric.label ?? ref.metric,
        format: metric.format,
        direction: tileDefinition(metric, ref).direction,
        amount: amountOf(metric),
        dated: date !== null,
      };
      const range: Range | null =
        period === "current"
          ? filters.range
          : period === "whole"
            ? (filters.whole ?? null)
            : filters.comparison;
      const built =
        range === null || (period !== "current" && date === null)
          ? null
          : mapAql(inputs, ref.metric, { date, range, anonymous });
      if (built === null)
        return {
          ...base,
          points: [],
          missing: 0,
          capped: false,
          csv: null,
          data: { columns: [], rows: [] },
          masked: false,
        };
      const rows: unknown[][] = [];
      const collect = async (answer: QueryAnswer) => {
        rows.push(...answer.result.records);
        let cursor = answer.next_cursor;
        while (
          answer.result_id !== null &&
          cursor !== null &&
          rows.length <= cap
        ) {
          const next = await resultPage(
            answer.result_id,
            cursor,
            built.page_size,
            signal,
          );
          rows.push(...next.result.records);
          cursor = next.next_cursor;
        }
        return answer;
      };
      const answer =
        source === undefined
          ? // The query and its pages are one page read.
            await pageRead(client, signal, async () =>
              collect(
                await read(
                  api.POST("/api/v1/query", {
                    signal,
                    body: {
                      dataset: mapDataset(inputs, ref),
                      aql: built.aql,
                      limit: built.limit,
                      page_size: built.page_size,
                      input: scopedInput(filters.input, parameter),
                    },
                  }),
                ),
              ),
            )
          : await pagePart(
              client,
              source,
              partNames.period(source.name, period),
              signal,
            ).then((first) =>
              first.next_cursor === null
                ? collect(first)
                : pageRead(client, signal, () => collect(first)),
            );
      const capped = rows.length > cap;
      if (capped) rows.length = cap;
      const { points, missing, masked } = placedPoints(
        built.fields,
        answer,
        rows,
      );
      return {
        ...base,
        points,
        missing,
        capped,
        masked,
        csv: pageCsv(
          answer,
          source,
          source ? partNames.period(source.name, period) : "",
        ),
        data: { columns: answer.columns, rows },
      };
    },
  });

/** The fields a heat layer's query reads, as a map block's own inputs name them. */
const heatInputs = (heat: MapHeat): Readonly<Record<string, unknown>> => ({
  points: heat.points,
  latitude: heat.latitude,
  longitude: heat.longitude,
  ...(heat.label !== undefined && { label: heat.label }),
  dataset: heat.dataset,
});

/**
 * A map's heat layer: its places weighted by its metric over the page's
 * period, through the same query a map's points send, from the page read's
 * `map_heat` part when `source` names it. It reads no comparison.
 */
export const heatQuery = (
  heat: MapHeat,
  filters: PageFilters,
  parameter: Parameter,
  descriptor?: PageMetricRead,
  source?: PartSource,
  anonymous = false,
) =>
  mapQuery(
    heat.metric,
    heatInputs(heat),
    filters,
    parameter,
    "current",
    descriptor,
    source,
    anonymous,
  );

/**
 * The photos of these points, by key: what the list asks for as it comes into
 * view. A point without one, or one the reader may not see, is left out.
 */
export async function mapPhotos(
  client: QueryClient,
  signal: AbortSignal,
  inputs: Readonly<Record<string, unknown>>,
  ref: MetricRef,
  keys: readonly string[],
): Promise<Map<string, string>> {
  const built = mapPhotosQuery(inputs);
  if (built === null || keys.length === 0) return new Map();
  const { result, masked_fields: masked } = await runQuery(
    client,
    signal,
    mapDataset(inputs, ref),
    built.aql,
    {
      filters: [{ field: built.field, operator: "is", values: [...keys] }],
      conditions: [],
      sorts: [],
      dateDrills: [],
    },
  );
  if (masked?.some(({ field }) => field === built.image || field === built.key))
    return new Map();
  const key = result.fields.indexOf(built.key);
  const image = result.fields.indexOf(built.image);
  return new Map(
    result.records.flatMap((row): [string, string][] => {
      const photo: unknown = row[image];
      return typeof photo === "string" ? [[text(row[key]), photo]] : [];
    }),
  );
}
