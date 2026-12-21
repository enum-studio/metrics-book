import { formatValue, pointsText } from "@metrics-book/charts";
import {
  mapDataset,
  mapMixQuery,
  MAP_MIX_ROWS,
  mapPointLimit,
} from "@metrics-book/charts/page-queries";
import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import { resultPage } from "../../../api/result-page";
import type { MapPoint } from "../../../charts/map-layout";
import {
  metricDefinition,
  numberCell,
  pageRead,
  type MetricRef,
} from "../../data";
import type { PageFilters } from "../../filters";
import { pageCsv, type PageCsv } from "../../page-csv";
import { readKeyed, type QueryAnswer } from "../../page-read";
import { Explained, type Meaning } from "../../../shell/explained";
import type { PageMetricRead } from "../../viewer";
import { scopedInput, type Parameter } from "../types";
import { CategoryIcon, tint } from "./category";
import "./mix.css";

/** One part of a place: its share there, and its share of all places together. */
export type MixPart = { name: string; share: number; average: number };

/** How much more of a place one part is than of all places together. */
export const lift = ({ share, average }: MixPart) => share - average;

/** Each place's parts by `placeOf`, the part that stands out most first. */
export type Mixes = ReadonlyMap<string, readonly MixPart[]>;

/** A place's id across the points' answers and the mix's, which read other columns. */
export const placeOf = ({
  key,
  latitude,
  longitude,
}: Pick<MapPoint, "key" | "latitude" | "longitude">) =>
  JSON.stringify([key, latitude, longitude]);

/**
 * Each place's parts set against all places together. A part's share is of
 * its own place, so a small place and a large one compare alike. A part below
 * zero, such as sales a refund outweighs, counts as none.
 */
export function mixesOf(
  rows: readonly { place: string; part: string; value: number | null }[],
): Mixes {
  const everywhere = new Map<string, number>();
  const places = new Map<string, Map<string, number>>();
  let all = 0;
  for (const { place, part, value } of rows) {
    const amount = Math.max(0, value ?? 0);
    if (!Number.isFinite(amount)) continue;
    all += amount;
    everywhere.set(part, (everywhere.get(part) ?? 0) + amount);
    const own = places.get(place) ?? new Map<string, number>();
    own.set(part, (own.get(part) ?? 0) + amount);
    places.set(place, own);
  }
  const mixes = new Map<string, readonly MixPart[]>();
  for (const [place, own] of places) {
    const total = [...own.values()].reduce((sum, each) => sum + each, 0);
    if (total === 0) continue;
    mixes.set(
      place,
      [...everywhere]
        // Rows without a part still count in the whole, but name nothing.
        .filter(([name]) => name !== "")
        .map(([name, amount]) => ({
          name,
          share: (own.get(name) ?? 0) / total,
          average: amount / all,
        }))
        .sort(
          (left, right) =>
            lift(right) - lift(left) || left.name.localeCompare(right.name),
        ),
    );
  }
  return mixes;
}

export type MixAnswer = {
  mixes: Mixes;
  /** Every part, in name order, so each keeps its colour whatever stands out. */
  parts: readonly string[];
  capped: boolean;
  /** The reader sees the places, the parts or the metric masked, so nothing can be compared. */
  masked: boolean;
  csv: PageCsv | null;
  data: { columns: QueryAnswer["columns"]; rows: unknown[][] };
};

const cellText = (cell: unknown) =>
  typeof cell === "string"
    ? cell
    : typeof cell === "number" || typeof cell === "boolean"
      ? String(cell)
      : "";

/** What a map's places are made of over the page's period: its first metric, split by the mix's dimension. */
export const mixQuery = (
  ref: MetricRef,
  inputs: Readonly<Record<string, unknown>>,
  filters: PageFilters,
  parameter: Parameter,
  descriptor?: PageMetricRead,
  anonymous = false,
) =>
  queryOptions({
    ...readKeyed(
      [
        "pages",
        "map-mix",
        ref,
        inputs,
        anonymous,
        filters.range,
        filters.input,
        parameter,
        ...(descriptor === undefined ? [] : [descriptor]),
      ],
      undefined,
    ),
    retry: false,
    queryFn: async ({ client, signal }): Promise<MixAnswer> => {
      const metric =
        descriptor?.metric ??
        (await metricDefinition(client, ref, descriptor?.viewer));
      const built = mapMixQuery(inputs, ref.metric, {
        date: metric.values?.date ?? null,
        range: filters.range,
        anonymous,
      });
      if (built === null) throw new Error("The map names no mix.");
      const rows: unknown[][] = [];
      // The query and its pages are one page read.
      const answer = await pageRead(client, signal, async () => {
        const first = await read(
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
        );
        rows.push(...first.result.records);
        let cursor = first.next_cursor;
        while (cursor !== null) {
          const next = await resultPage(
            first.result_id,
            cursor,
            built.page_size,
            signal,
          );
          rows.push(...next.result.records);
          cursor = next.next_cursor;
        }
        return first;
      });
      const most = anonymous ? mapPointLimit(true) : MAP_MIX_ROWS;
      const capped = rows.length > most;
      if (capped) rows.length = most;
      const at = (name: string) => answer.result.fields.indexOf(name);
      const { fields, by } = built;
      const column = {
        key: at(fields.key),
        latitude: at(fields.latitude),
        longitude: at(fields.longitude),
        part: at(by),
        value: at(fields.value),
      };
      const read_ = rows.map((row) => ({
        place: placeOf({
          key: cellText(row[column.key]),
          latitude: Number(row[column.latitude]),
          longitude: Number(row[column.longitude]),
        }),
        part: cellText(row[column.part]),
        value: numberCell(row[column.value]),
      }));
      const wanted = [
        fields.key,
        fields.latitude,
        fields.longitude,
        by,
        fields.value,
      ];
      return {
        mixes: mixesOf(read_),
        parts: [...new Set(read_.map(({ part }) => part))]
          .filter((part) => part !== "")
          .sort((left, right) => left.localeCompare(right)),
        capped,
        masked:
          answer.masked_fields?.some(({ field }) => wanted.includes(field)) ===
          true,
        csv: pageCsv(answer, undefined, ""),
        data: { columns: answer.columns, rows },
      };
    },
  });

/**
 * The points coloured by the part that stands out most in each, and how far it
 * does. A point whose parts all stand within `atLeast` of all points' keeps
 * neither: it is close to the average.
 */
export const mixedPoints = (
  points: readonly MapPoint[],
  mixes: Mixes,
  idOf: (point: MapPoint) => string,
  atLeast = 0,
): MapPoint[] =>
  points.map((point) => {
    const [most] = mixes.get(placeOf(point)) ?? [];
    const first =
      most !== undefined && lift(most) >= atLeast ? most : undefined;
    return {
      ...point,
      // The place stays the same point when what colours it changes.
      id: idOf(point),
      category: first?.name ?? null,
      value: first === undefined ? null : lift(first),
    };
  });

/** Room for the furthest apart, half of it above the average and half below. */
const SHOWN = 8;
/** Bars never fill their half for less than this, so small differences look small. */
const LEAST_SCALE = 0.05;

/** A place's parts beside those of all places: longer to the right is more of it, to the left less. */
export function MixBars({
  metric,
  meaning,
  parts,
  nameOf,
  colours,
  brand,
}: {
  /** The metric the shares are of, by its name. */
  metric: string;
  meaning: Meaning | undefined;
  parts: readonly MixPart[];
  nameOf: (name: string) => string;
  colours: ReadonlyMap<string, string>;
  brand: Parameters<typeof formatValue>[2];
}) {
  const shown = [...parts]
    .sort((left, right) => Math.abs(lift(right)) - Math.abs(lift(left)))
    .slice(0, SHOWN)
    .sort((left, right) => lift(right) - lift(left));
  const scale = Math.max(
    LEAST_SCALE,
    ...shown.map((part) => Math.abs(lift(part))),
  );
  return (
    <section className="city-mix" aria-label="Compared with all places">
      <div className="city-mix-head">
        <h4>
          <Explained alone meaning={meaning}>
            {metric}
          </Explained>
        </h4>
        <span>Share</span>
        <span>vs all places</span>
      </div>
      <ul>
        {shown.map((part) => {
          const by = lift(part);
          const share = formatValue(part.share, "0%", brand);
          const average = formatValue(part.average, "0%", brand);
          return (
            <li
              key={part.name}
              title={`${share} here, ${average} in all places`}
              data-less={by < 0 ? "" : undefined}
              ref={(element) => {
                tint(colours.get(part.name))(element);
                element?.style.setProperty(
                  "--reach",
                  `${String((Math.abs(by) / scale) * 50)}%`,
                );
              }}
            >
              <span className="city-mix-icon">
                <CategoryIcon category={part.name} size={16} />
              </span>
              <span className="city-mix-name">{nameOf(part.name)}</span>
              <span className="city-mix-share">{share}</span>
              <span className="city-mix-bar" aria-hidden="true" />
              <span className="city-mix-by">{pointsText(by, "0%", brand)}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
