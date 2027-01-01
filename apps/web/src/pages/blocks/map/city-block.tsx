import {
  changeText,
  percentFormat,
  pointsText,
  relativeChange,
} from "@metrics-book/charts";
import { figureId } from "@metrics-book/charts/block-view";
import {
  mapMetricPlanned,
  mapCountOf,
  mapMixOf,
  partNames,
} from "@metrics-book/charts/page-queries";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  categoryColours,
  categoryNames,
  numeric,
  pointId,
  type MapPoint,
} from "../../../charts/map-layout";
import { useNamedPoints } from "./names";
import { ApiError } from "../../../api/client";
import { useChartTheme } from "../../../charts/theme";
import { brandQuery } from "../../../shell/brand";
import { readable } from "../../../shell/text";
import { useMeanings } from "../../meanings";
import { useBlockView } from "../../block-choices";
import { usePageNameOf, usePageValueNames } from "../../value-names";
import { partSource, useBlockRead } from "../../page-read";
import { PreviewIdentity } from "../../preview-context";
import {
  usePageMetricReads,
  usePageViewer,
  usePageViewerFailure,
} from "../../viewer";
import { DownloadCsv } from "../download-csv";
import { usePageDefinition } from "../records/data";
import { BlockEmpty, BlockFailure, NO_PLACES } from "../state";
import { metricRefs, type BlockProps } from "../types";
import { City, type CityProps, type PointChange } from "./city";
import { mapPhotos, mapQuery, type MapAnswer } from "./data";
import { compactValue } from "../../../charts/compact-value";
import { countsOf, trustedPoints } from "./count";
import { MixBars, mixedPoints, mixQuery, placeOf } from "./mix";
import { mapNotes, pointPage, valueText } from "./point";
import { EVERYWHERE } from "./place";
import type { Photos } from "./photo";
import { PointPages } from "./point-pages";
import { useHeatLayer } from "./heat";
import { BlockSkeleton, PageSkeleton } from "../skeleton";

/** How long the list must rest before its photos are read, so a pan asks once. */
const REST = 250;

/** The photos of the points the list has shown, read as it shows them. */
function useListPhotos(
  wanted: boolean,
  read: (
    keys: readonly string[],
    signal: AbortSignal,
  ) => Promise<ReadonlyMap<string, string>>,
) {
  const [photos, setPhotos] = useState<Photos>(new Map());
  const asked = useRef(new Set<string>());
  const timer = useRef<number>(undefined);
  const stop = useRef<AbortController>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    stop.current = controller;
    return () => {
      window.clearTimeout(timer.current);
      controller.abort();
    };
  }, []);
  const onListed = useCallback(
    (points: readonly MapPoint[]) => {
      if (!wanted) return;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        const signal = stop.current?.signal;
        const keys = [...new Set(points.map(({ key }) => key))].filter(
          (key) => !asked.current.has(key),
        );
        if (keys.length === 0 || signal === undefined || signal.aborted) return;
        for (const key of keys) asked.current.add(key);
        read(keys, signal).then(
          (found) => {
            if (!signal.aborted)
              setPhotos((before) => new Map([...before, ...found]));
          },
          // A card without its photo shows its type's icon, and asks again
          // when the list next changes.
          () => {
            for (const key of keys) asked.current.delete(key);
          },
        );
      }, REST);
    },
    [wanted, read],
  );
  return { photos, onListed };
}

/** The first metric the reader may see, the count only when it is alone. */
const firstOf = (refused: readonly boolean[], countAt: number) => {
  const other = refused.findIndex((is, at) => !is && at !== countAt);
  return other === -1 ? refused.indexOf(false) : other;
};

/** The most choices that stand as buttons on a map without types; more stay under Sort by. */
const SWITCHED = 4;

/**
 * The map block over streets: the page's points under its filters, each with
 * its change on the comparison period, and the page a point opens beside them.
 */
export default function CityBlock({
  inputs,
  filters,
  parameter,
  places,
  asked,
  onPlace,
  tiles,
  views,
  onUnable,
}: Pick<BlockProps, "inputs" | "filters" | "parameter"> &
  Pick<
    CityProps,
    "tiles" | "views" | "onUnable" | "places" | "asked" | "onPlace"
  >) {
  const metrics = useMemo(() => metricRefs(inputs.metrics), [inputs.metrics]);
  const mix = useMemo(() => mapMixOf(inputs), [inputs]);
  const [chosen, setChosen] = useBlockView("map", "metric");
  // "Buys more of" stands after the metrics, as the choice `mix`.
  const index =
    chosen === "mix" && mix !== null
      ? metrics.length
      : Math.max(
          0,
          metrics.findIndex((each) => figureId(each) === chosen),
        );
  const setIndex = (at: number) => {
    const picked = metrics[at];
    setChosen(
      picked === undefined
        ? at === metrics.length
          ? "mix"
          : undefined
        : figureId(picked),
    );
  };
  const [filtering, setFiltering] = useState(false);
  // Set once the chosen metric has no place: the others are read too, to know
  // whether there is a map at all.
  const [searching, setSearching] = useState(false);
  const still = useContext(PreviewIdentity) !== undefined;
  const PointPage = useContext(PointPages);
  const scope = usePageViewer(true);
  const viewerFailure = usePageViewerFailure();
  const meanings = useMeanings(scope);
  const descriptors = usePageMetricReads(scope, metrics);
  const read = useBlockRead();
  const page = usePageDefinition();
  const brand = useQuery(brandQuery).data;
  const theme = useChartTheme();
  const client = useQueryClient();
  const anonymous = scope === "anonymous";
  // What a place stands out for has no change of its own to show.
  const compared =
    inputs.compare === true &&
    filters.comparison !== null &&
    index < metrics.length;
  const heat = useHeatLayer({ inputs, filters, parameter, scope, anonymous });
  // One of the map's own metrics says how much each point rests on.
  const count = useMemo(() => mapCountOf(inputs), [inputs]);
  const countAt = useMemo(
    () =>
      metrics.findIndex(
        ({ dataset, metric }) =>
          dataset === count?.metric.dataset && metric === count.metric.metric,
      ),
    [count, metrics],
  );
  const period = (at: number, which: "current" | "comparison" | "whole") => {
    const ref = metrics[at] ?? { dataset: "", metric: "" };
    const planned = mapMetricPlanned(at);
    const descriptor = descriptors[at];
    const query = mapQuery(
      ref,
      inputs,
      filters,
      parameter,
      which,
      descriptor ?? undefined,
      planned ? partSource(read ?? undefined, partNames.map(at)) : undefined,
      anonymous,
    );
    const on =
      descriptor !== null &&
      !(planned && read === null) &&
      (which === "current"
        ? at === index ||
          at === countAt ||
          filtering ||
          searching ||
          (at === 0 && index === metrics.length)
        : at === index &&
          compared &&
          (which === "comparison" || filters.whole !== undefined));
    return on ? query : { ...query, enabled: false };
  };
  // The mix is the last choice of the picker: the first metric's points,
  // coloured by what each has more of than all of them together.
  const mixAt = mix === null ? -1 : metrics.length;
  const single = useQueries({
    queries: metrics.map((_, at) => period(at, "current")),
  });
  const first = single[0];
  const mixOptions = mixQuery(
    metrics[0] ?? { dataset: "", metric: "" },
    inputs,
    filters,
    parameter,
    descriptors[0] ?? undefined,
    anonymous,
  );
  const mixRead = useQuery({
    ...mixOptions,
    // It waits for the map itself, which opens without it.
    enabled: mix !== null && descriptors[0] !== null && first?.data != null,
  });
  const mixed = useMemo<MapAnswer | undefined>(
    () =>
      mix === null || first?.data === undefined || mixRead.data === undefined
        ? undefined
        : {
            ...first.data,
            points: mixedPoints(
              first.data.points,
              mixRead.data.mixes,
              pointId,
              mix.atLeast,
            ),
            capped: first.data.capped || mixRead.data.capped,
            label: mix.label,
            amount: false,
            csv: mixRead.data.csv,
            data: mixRead.data.data,
          },
    [mix, first?.data, mixRead.data],
  );
  const counting = single[countAt];
  const counts = useMemo(
    () => (count === null ? null : countsOf(counting?.data, count.atLeast)),
    [count, counting?.data],
  );
  const answers = [
    ...single,
    ...(mix === null
      ? []
      : [{ data: mixed, error: first?.error ?? mixRead.error }]),
  ];
  const comparison = useQuery(period(index, "comparison"));
  const whole = useQuery(period(index, "whole"));
  const current = answers[index];
  const latest = current?.data;
  const before = compared ? comparison.data : undefined;
  // The points over complete days, which a change is of where the map's own hold more.
  const done = compared && filters.whole !== undefined ? whole.data : undefined;
  const ready =
    latest !== undefined &&
    // An average or a mix waits for the counts that say which places to trust.
    (latest.amount || counting?.isPending !== true) &&
    (!compared ||
      !latest.dated ||
      (before !== undefined &&
        (filters.whole === undefined || done !== undefined)));
  // The map stays up while another metric or period is read, showing the last
  // answer whole: its name, its numbers and its changes belong together.
  type Shown = {
    index: number;
    now: MapAnswer;
    before?: MapAnswer;
    done?: MapAnswer;
  };
  const [held, setHeld] = useState<Shown>();
  if (
    ready &&
    (held?.now !== latest ||
      held.before !== before ||
      held.done !== done ||
      held.index !== index)
  )
    setHeld({
      index,
      now: latest,
      ...(before && { before }),
      ...(done && { done }),
    });

  // A metric this reader may not see leaves the picker and the filters, for as
  // long as the block is open: who may see it does not change with a filter.
  // The map shows the last one it could, or the first that answers. When none
  // does, the block says why.
  const [unseen, setUnseen] = useState<readonly boolean[]>([]);
  const refused = answers.map(
    ({ error }, at) =>
      unseen[at] === true ||
      (at === mixAt && mixRead.data?.masked === true) ||
      (error instanceof ApiError && error.status === 403),
  );
  if (refused.some((is, at) => is && unseen[at] !== true)) setUnseen(refused);
  const seen =
    held !== undefined && refused[held.index] !== true
      ? held.index
      : firstOf(refused, countAt);
  if (refused[index] === true && seen !== -1) setIndex(seen);

  // Each metric's last answer stays until its next one, so a filter on it
  // holds while the page's own filters change.
  const [kept, setKept] = useState<readonly (MapAnswer | undefined)[]>([]);
  if (answers.some(({ data }, at) => data !== undefined && kept[at] !== data))
    setKept(answers.map(({ data }, at) => data ?? kept[at]));

  const metric = metrics[0];
  const photosOf = useCallback(
    (keys: readonly string[], signal: AbortSignal) =>
      mapPhotos(
        client,
        signal,
        inputs,
        metric ?? { dataset: "", metric: "" },
        keys,
      ),
    [client, inputs, metric],
  );
  const { photos, onListed } = useListPhotos(
    typeof inputs.image === "string" && !still,
    photosOf,
  );
  const drawsMix = mix !== null && held?.index === mixAt;
  const named = useMemo(
    () => (drawsMix ? { ...inputs, category: mix.by } : inputs),
    [drawsMix, inputs, mix],
  );
  const trusted = useMemo(
    () => trustedPoints(held?.now, counts),
    [held, counts],
  );
  const points = useNamedPoints(trusted, named);
  const nameOf = usePageNameOf();
  const valueNames = usePageValueNames();
  const kinds = useMemo(
    () =>
      categoryColours(
        mixRead.data?.parts ?? [],
        theme,
        mix === null ? undefined : valueNames[mix.by],
      ),
    [mixRead.data, theme, mix, valueNames],
  );
  const categories = useMemo(() => {
    const values = valueNames[String(inputs.category)];
    return categoryColours(
      categoryNames(held?.now.points ?? [], values).filter(
        (name) => name !== "",
      ),
      theme,
      values,
    );
  }, [held, theme, valueNames, inputs.category]);
  const changes = useMemo(() => {
    const found = new Map<string, PointChange>();
    if (held?.before === undefined || brand === undefined) return found;
    const { format, direction } = held.now;
    const { points } = held.done ?? held.now;
    const earlier = new Map(
      held.before.points.map((point) => [pointId(point), point.value]),
    );
    for (const point of points) {
      const was = earlier.get(pointId(point));
      if (was === undefined || !numeric(was) || !numeric(point.value)) continue;
      const rate = percentFormat(format);
      const change = rate
        ? point.value - was
        : relativeChange(point.value, was);
      if (change !== null)
        found.set(pointId(point), {
          change,
          direction,
          text: rate
            ? pointsText(change, format, brand)
            : changeText(change, brand),
        });
    }
    return found;
  }, [held, brand]);
  const values = answers.map(({ data }, at) => data ?? kept[at]);
  const failed = answers.map(({ error }) => error != null);
  const said = useMemo(
    () => {
      const read = (at: number) => {
        const data = values[at];
        return {
          value: String(at),
          values:
            data &&
            new Map(
              (trustedPoints(data, counts) ?? []).map((point) => [
                pointId(point),
                point.value,
              ]),
            ),
          capped: data?.capped ?? false,
          failed: failed[at] ?? false,
        };
      };
      return [
        ...metrics.map((ref, at) => ({
          ...read(at),
          name: ref.heading ?? values[at]?.label ?? readable(ref.metric),
          meaning: meanings.metric(
            ref.dataset,
            ref.metric,
            readable(ref.metric),
          ),
          text: (value: MapPoint["value"]) =>
            brand === undefined
              ? String(value ?? "")
              : valueText(value, values[at]?.format ?? null, brand),
          short: (value: MapPoint["value"]) => {
            if (brand === undefined) return String(value ?? "");
            const format = values[at]?.format ?? null;
            return (
              (numeric(value) ? compactValue(value, format, brand) : null) ??
              valueText(value, format, brand)
            );
          },
        })),
        ...(mix === null
          ? []
          : [
              {
                ...read(mixAt),
                name: mix.label,
                meaning: {
                  name: mix.label,
                  text: "What each place has more of than all places together, and how much bigger its share is there.",
                },
                text: (value: MapPoint["value"]) =>
                  !numeric(value) || brand === undefined
                    ? "No value"
                    : pointsText(value, "0%", brand),
              },
            ]),
      ];
    },
    // Each answer is its own object until it is read again.
    [metrics, mix, mixAt, meanings, brand, counts, ...values, ...failed],
  );

  const countText = said[countAt]?.text;
  const countMeaning = said[countAt]?.meaning;
  const countOf = useCallback(
    (point: MapPoint) => {
      const found = counts?.get(pointId(point));
      return count === null || found === undefined || countText === undefined
        ? null
        : {
            text: countText(found.value ?? 0),
            label: count.label,
            meaning: countMeaning,
          };
    },
    [count, counts, countText, countMeaning],
  );
  const few = (point: MapPoint) =>
    held?.now.amount === false && counts?.get(pointId(point))?.few === true;
  /** Why a point shows no value, when it has one that says too little. */
  const quietOf = (point: MapPoint) =>
    few(point)
      ? "Too few to compare"
      : drawsMix &&
          point.value === null &&
          mixRead.data?.mixes.has(placeOf(point)) === true
        ? "Close to average"
        : null;

  // The count shows beside every point, so it needs no button of its own.
  const choices = answers.length - (countAt > 0 ? 1 : 0);
  const withheld = refused.join();
  const shown = useMemo(
    () => said.filter((_, at) => refused[at] !== true),
    // Each read makes its own array of the same answers.
    [said, withheld],
  );

  if (scope === null && viewerFailure !== null)
    return <BlockFailure error={viewerFailure} />;
  const error = current?.error ?? comparison.error ?? whole.error;
  // A metric that fails leaves the one before it up, as long as that one
  // still answers the page's filters.
  const standing =
    held !== undefined &&
    held.index !== index &&
    answers[held.index]?.data === held.now;
  if (error != null && !standing) return <BlockFailure error={error} />;
  // The map opens with its heat, so a print never misses it; after that the
  // heat it has stays until the next one is read.
  if (
    held === undefined ||
    brand === undefined ||
    (heat?.pending === true && heat.answer === undefined)
  )
    return <BlockSkeleton what="the map" shape="map" />;
  // Without one place there is no map to draw, only the world. Another metric
  // may still have places, so each is heard first.
  const heatless =
    heat === null || (heat.answer?.points.length === 0 && heat.note === "");
  if (
    heatless &&
    held.now.points.length === 0 &&
    single.every(({ data }) => (data?.points.length ?? 0) === 0)
  ) {
    if (!searching) setSearching(true);
    if (single.some(({ isPending }) => isPending))
      return <BlockSkeleton what="the map" shape="map" />;
    // One that did not load may have places: that is a failure, not an empty map.
    const unread = single.find(
      ({ data, error }, at) =>
        error !== null && data === undefined && refused[at] !== true,
    );
    if (unread !== undefined) return <BlockFailure error={unread.error} />;
    // One the reader may not have has no answer, and then not all read nothing.
    return single.some(({ data }) => (data?.data.rows.length ?? 0) > 0) ? (
      <BlockEmpty>{NO_PLACES}</BlockEmpty>
    ) : (
      <BlockEmpty
        filtered
        dated={held.now.dated}
        nothing={single.every(({ data }) => data?.data.rows.length === 0)}
      />
    );
  }
  const csv =
    typeof inputs.csv === "boolean" ? inputs.csv : (page?.csv ?? true);
  const { link } = inputs;
  return (
    <City
      tiles={tiles}
      places={places}
      asked={asked}
      opensEverywhere={inputs.opens === EVERYWHERE}
      onPlace={onPlace}
      points={points}
      capped={held.now.capped}
      categories={drawsMix ? kinds : categories}
      metrics={shown}
      counted={countAt > 0 ? String(countAt) : undefined}
      chosen={String(index)}
      drawn={String(held.index)}
      busy={!ready && error == null}
      onMetric={(value) => {
        setIndex(Number(value));
      }}
      onFilters={() => {
        setFiltering(true);
      }}
      switches={
        inputs.category === undefined && choices > 1 && choices <= SWITCHED
      }
      mix={
        mix === null || mixRead.data === undefined || refused[mixAt] === true
          ? null
          : (point) => {
              const parts = mixRead.data.mixes.get(placeOf(point));
              if (counts?.get(pointId(point))?.few === true)
                return (
                  <p className="city-mix-few">
                    Too few {count?.label} to compare
                  </p>
                );
              return (
                parts !== undefined && (
                  <MixBars
                    parts={parts}
                    metric={said[0]?.name ?? ""}
                    meaning={said[0]?.meaning}
                    nameOf={(name) => nameOf(name, mix.by)}
                    colours={kinds}
                    brand={brand}
                  />
                )
              );
            }
      }
      changeOf={(point) =>
        // A change needs as much behind it as the number it changes.
        few(point) ? null : (changes.get(pointId(point)) ?? null)
      }
      countOf={countOf}
      quietOf={quietOf}
      sized={held.now.amount}
      leads={drawsMix}
      views={views}
      pictured={typeof inputs.image === "string"}
      photos={photos}
      onListed={onListed}
      notes={[
        mapNotes(held.now, {
          anonymous,
          undated: compared && !held.now.dated,
        }),
        heat?.note ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      heat={
        heat?.answer === undefined
          ? null
          : {
              points: heat.answer.points,
              name: heat.answer.label,
              shown: heat.shown,
              onShown: heat.onShown,
            }
      }
      actions={
        !still &&
        held.now.points.length > 0 && (
          <DownloadCsv csv={csv ? (held.now.csv ?? undefined) : undefined} />
        )
      }
      page={
        typeof link === "string" && PointPage !== null
          ? (point) => {
              const path = pointPage(link, point);
              return (
                path !== null && (
                  <Suspense fallback={<PageSkeleton />}>
                    <PointPage key={path} path={path} />
                  </Suspense>
                )
              );
            }
          : null
      }
      still={still}
      onUnable={onUnable}
    />
  );
}
