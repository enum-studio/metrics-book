import { PictureChoice } from "../block-image";
import { DownloadCsv } from "../download-csv";
import { figureId } from "@metrics-book/charts/block-view";
import {
  mapMetricPlanned,
  mapViews,
  partNames,
  type MapView,
} from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import type { MapRoam } from "../../../charts/map";
import {
  categoryNames,
  fitBounds,
  pointsInView,
  topPoints,
  valueRange,
  type Bounds,
  type MapPoint,
} from "../../../charts/map-layout";
import { useNamedPoints } from "./names";
import { brandQuery } from "../../../shell/brand";
import { Explained } from "../../../shell/explained";
import { Loading } from "../../../shell/states";
import { readable } from "../../../shell/text";
import { otherPageSearch, pagesSearch } from "../../../url-state";
import { trendComparisonName } from "../../filters";
import { useMeanings } from "../../meanings";
import { PreviewIdentity } from "../../preview-context";
import { useBlockView } from "../../block-choices";
import { partSource, useBlockRead } from "../../page-read";
import {
  usePageMetricRead,
  usePageViewer,
  usePageViewerFailure,
} from "../../viewer";
import { MetricSelect } from "../metric-select";
import { usePageDefinition } from "../records/data";
import { usePageValueNames } from "../../value-names";
import { BlockEmpty, BlockFailure, NO_PLACES } from "../state";
import { metricRefs, type BlockProps } from "../types";
import type { CityProps } from "./city";
import { mapQuery, type MapAnswer } from "./data";
import { HeatSwitch, useHeatLayer } from "./heat";
import { EVERYWHERE, MAP_PLACE, mapPlaces, shownPlace } from "./place";
import { PlacePicker } from "./place-picker";
import { mapNotes, pointPage, valueText } from "./point";
import { drawsStreets, streetsQuery } from "./streets";

// The chart, its chart types and the basemap load only when a map draws.
const MapChart = lazy(() => import("../../../charts/map"));
const CityBlock = lazy(() => import("./city-block"));

/** How many points the list beside the map names. */
export const LIST_POINTS = 10;

const VIEW_NAMES: Readonly<Record<MapView, string>> = {
  points: "Points",
  heatmap: "Heatmap",
  clusters: "Clusters",
};

function PointName({ link, point }: { link: unknown; point: MapPoint }) {
  const page = pointPage(link, point);
  return page === null ? (
    <span className="min-w-0 truncate">{point.label}</span>
  ) : (
    <Link
      className="link min-w-0 truncate"
      to="/pages/$"
      params={{ _splat: page }}
      search={(previous) => otherPageSearch(previous)}
    >
      {point.label}
    </Link>
  );
}

/** The points in view, highest first, each opening its page as the map's point does. */
function PointList({
  points,
  capped,
  still,
  link,
  metric,
  text,
}: {
  points: readonly MapPoint[];
  /** The answer was cut at the cap, so there are more points than these. */
  capped: boolean;
  still: boolean;
  link: unknown;
  metric: string;
  text: (value: MapPoint["value"]) => string;
}) {
  const [all, setAll] = useState(false);
  const listed = topPoints(points, all ? points.length : LIST_POINTS);
  const count = `${points.length.toLocaleString()} ${points.length === 1 ? "point" : "points"} in view`;
  return (
    <section
      aria-label="Points in view"
      data-map-list
      className="flex min-w-0 flex-col gap-2"
    >
      <p className="text-meta text-ink-secondary tabular-nums">
        {capped ? `At least ${count}` : count}
      </p>
      {listed.length > 0 && (
        <>
          <h4 className="text-meta font-medium text-ink-secondary">
            {all ? "Every point in view" : `Top ${String(listed.length)}`} by{" "}
            {metric}
          </h4>
          <ol className="flex min-w-0 flex-col gap-1 text-meta text-ink">
            {listed.map((point) => (
              <li
                key={[
                  point.key,
                  point.latitude,
                  point.longitude,
                  point.category ?? "",
                ].join("\u0000")}
                className="flex min-w-0 items-baseline justify-between gap-3"
              >
                <span className="flex min-w-0 flex-col">
                  <PointName link={link} point={point} />
                  {point.category !== null && (
                    <span className="truncate text-ink-secondary">
                      {point.categoryName ?? point.category}
                    </span>
                  )}
                </span>
                <span className="shrink-0 tabular-nums">
                  {text(point.value)}
                </span>
              </li>
            ))}
          </ol>
        </>
      )}
      {!still && points.length > LIST_POINTS && (
        <button
          type="button"
          className="mb-button self-start"
          aria-expanded={all}
          onClick={() => {
            setAll(!all);
          }}
        >
          {all
            ? `Show the top ${String(LIST_POINTS)}`
            : "Show every point in view"}
        </button>
      )}
    </section>
  );
}

/**
 * Points on a map. A block that names its places stands on streets, where this
 * deployment holds them and the browser can draw them; any other map keeps the
 * plain basemap.
 */
export default function MapBlock(props: BlockProps) {
  const { inputs } = props;
  const places = useMemo(() => mapPlaces(inputs), [inputs]);
  // A renderer without streets still opens on the place in the address.
  const address = useLocation({
    select: ({ search }) => pagesSearch({ ...search })[MAP_PLACE],
  });
  const asked = typeof address === "string" ? address : undefined;
  // Another map on the page shares the address: a place of its own moves only it.
  const [mine, setMine] = useState(asked);
  if (
    mine !== asked &&
    (asked === undefined ||
      asked === EVERYWHERE ||
      places.some(({ name }) => name === asked))
  )
    setMine(asked);
  const navigate = useNavigate();
  const onPlace = (name: string) => {
    void navigate({
      to: ".",
      replace: true,
      resetScroll: false,
      search: (previous: Record<string, unknown>) => ({
        ...previous,
        [MAP_PLACE]: name,
      }),
    });
  };
  const [able, setAble] = useState(() => places.length > 0 && drawsStreets());
  const streets = useQuery({ ...streetsQuery, enabled: able });
  // One object per extract: the map is made again for another.
  const tiles = useMemo(() => {
    const { data } = streets;
    return data?.version == null
      ? undefined
      : { ...data, version: data.version };
  }, [streets.data]);
  const views = useMemo(() => mapViews(inputs), [inputs]);
  if (!able || (streets.data !== undefined && tiles === undefined))
    return (
      <PlainMap {...props} places={places} asked={mine} onPlace={onPlace} />
    );
  const waiting = (
    // A page is not settled, so not exported, while its map's code loads.
    <div data-custom-settled="pending">
      <Loading what="the map" />
    </div>
  );
  if (tiles === undefined) return waiting;
  return (
    <Suspense fallback={waiting}>
      <CityBlock
        inputs={inputs}
        filters={props.filters}
        parameter={props.parameter}
        places={places}
        asked={mine}
        onPlace={onPlace}
        tiles={tiles}
        views={views}
        onUnable={() => {
          setAble(false);
        }}
      />
    </Suspense>
  );
}

/**
 * Points on a map, sized and coloured by a governed metric under the page's
 * filters, with the points in view listed beside it. The reader picks the
 * metric, or the category, and the view; a map that compares draws the
 * comparison period beside the current one.
 */
function PlainMap(
  props: BlockProps & Pick<CityProps, "places" | "asked" | "onPlace">,
) {
  const { inputs, filters, parameter, places, asked, onPlace } = props;
  const still = useContext(PreviewIdentity) !== undefined;
  const metrics = metricRefs(inputs.metrics);
  const views = mapViews(inputs);
  const category = typeof inputs.category === "string";
  const [choice, setChoice] = useBlockView("map", "metric");
  const [viewed, setView] = useBlockView("map", "view");
  const view = views.find((each) => each === viewed) ?? views[0] ?? "points";
  const [bounds, setBounds] = useState<Bounds | null>(null);
  // Where the reader zoomed, for the fit it was zoomed from: a new view or
  // metric keeps it, and a split map's two halves share it.
  const [roamed, setRoamed] = useState<{
    fit: string;
    roam: MapRoam;
  } | null>(null);
  const index = Math.max(
    0,
    metrics.findIndex((each) => figureId(each) === choice),
  );
  const metric = metrics[index];
  const scope = usePageViewer(true);
  const viewerFailure = usePageViewerFailure();
  const meanings = useMeanings(scope);
  const descriptor = usePageMetricRead(
    scope,
    metric ?? { dataset: "", metric: "" },
  );
  const read = useBlockRead();
  const page = usePageDefinition();
  const brand = useQuery(brandQuery);
  const navigate = useNavigate();
  // The page read answers the metric the map opens on; another reads on its
  // own once picked, as a trend's tab does.
  const planned = mapMetricPlanned(index);
  const source = planned
    ? partSource(read ?? undefined, partNames.map(index))
    : undefined;
  const anonymous = scope === "anonymous";
  const compared = inputs.compare === true && filters.comparison !== null;
  const waiting = descriptor === null || (planned && read === null);
  const period = (which: "current" | "comparison") => {
    const query = mapQuery(
      metric ?? { dataset: "", metric: "" },
      inputs,
      filters,
      parameter,
      which,
      descriptor ?? undefined,
      source,
      anonymous,
    );
    const off =
      metric === undefined || waiting || (which === "comparison" && !compared);
    return off ? { ...query, enabled: false } : query;
  };
  const current = useQuery(period("current"));
  const comparison = useQuery(period("comparison"));
  const heat = useHeatLayer({ inputs, filters, parameter, scope, anonymous });
  const heatPoints = heat?.answer?.points;
  const answer = current.data;
  const format = answer?.format ?? null;
  const text = useCallback(
    (value: MapPoint["value"]) =>
      brand.data === undefined
        ? String(value ?? "")
        : valueText(value, format, brand.data),
    [brand.data, format],
  );
  const other = compared ? comparison.data : undefined;
  // Both halves of a split map open on the same view and share one scale,
  // so a place's size reads the same on either side.
  // They also share one colour for each category.
  const named = useNamedPoints(answer?.points, inputs);
  const namedOther = useNamedPoints(other?.points, inputs);
  const values = usePageValueNames()[String(inputs.category)];
  const { fit, scale, categories, counts, place } = useMemo(() => {
    const everyPoint = [answer, other].flatMap(
      (each: MapAnswer | undefined) => each?.points ?? [],
    );
    // The map opens on its heat too, so no part of it lies out of sight.
    const everyPlace = [...everyPoint, ...(heatPoints ?? [])];
    const { counts, place } = shownPlace(
      places,
      answer?.points ?? [],
      asked,
      inputs.opens === EVERYWHERE,
    );
    return {
      counts,
      place,
      fit: place?.bounds ?? fitBounds(everyPlace),
      scale: valueRange(everyPoint),
      categories: categoryNames(everyPoint, values),
    };
  }, [answer, other, heatPoints, places, asked, inputs.opens, values]);
  const fitKey = JSON.stringify(fit);
  const roam = roamed?.fit === fitKey ? roamed.roam : null;
  const onRoam = useCallback(
    (next: MapRoam) => {
      setRoamed({ fit: fitKey, roam: next });
    },
    [fitKey],
  );
  const select = useCallback(
    (point: MapPoint) => {
      const target = pointPage(inputs.link, point);
      if (target !== null)
        void navigate({
          to: "/pages/$",
          params: { _splat: target },
          search: (previous) => otherPageSearch(previous),
        });
    },
    [inputs.link, navigate],
  );
  if (metric === undefined)
    return <BlockEmpty>This map names no metric.</BlockEmpty>;
  if (scope === null && viewerFailure !== null)
    return <BlockFailure error={viewerFailure} />;
  const error = current.error ?? comparison.error ?? brand.error;
  if (error !== null) return <BlockFailure error={error} />;
  if (
    answer === undefined ||
    brand.data === undefined ||
    (compared && comparison.data === undefined && answer.dated) ||
    // The map opens with its heat, so a print never misses it; after that the
    // heat it has stays until the next one is read, as the points do.
    (heat?.pending === true && heat.answer === undefined)
  )
    return <Loading what="the map" />;
  const csv =
    typeof inputs.csv === "boolean" ? inputs.csv : (page?.csv ?? true);
  const colour = choice === "category" ? "category" : "value";
  const inView = pointsInView(named, bounds ?? place?.bounds ?? null);
  const choices = [
    ...metrics.map((each, at) => ({
      value: String(at),
      name: each.heading ?? readable(each.metric),
      meaning: meanings.metric(
        each.dataset,
        each.metric,
        readable(each.metric),
      ),
    })),
    ...(category
      ? [
          {
            value: "category",
            name: readable(String(inputs.category).split(".").at(-1) ?? ""),
            meaning: meanings.dimension(
              String(inputs.category),
              readable(String(inputs.category).split(".").at(-1) ?? ""),
            ),
          },
        ]
      : []),
  ];
  const chosen = choice === "category" ? "category" : String(index);
  const pick = (value: string) => {
    const picked = metrics[Number(value)];
    setChoice(value === "category" ? value : picked && figureId(picked));
  };
  const comparisonName = trendComparisonName("day", filters.compare);
  const halves = [
    { name: "This period", points: named, onBounds: setBounds },
    ...(compared && comparison.data !== undefined && answer.dated
      ? [{ name: comparisonName, points: namedOther, onBounds: undefined }]
      : []),
  ];
  const notes = [
    mapNotes(answer, {
      anonymous,
      undated:
        inputs.compare === true && filters.comparison !== null && !answer.dated,
    }),
    heat?.note ?? "",
    answer.points.length === 0 && (heat?.answer?.points.length ?? 0) > 0
      ? "The heat is not shown: there are no points to lay it under."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  // The heat reads the page's period alone, so it lies under that half.
  const heated =
    heat?.shown === true &&
    heat.answer !== undefined &&
    heat.answer.points.length > 0
      ? heat.answer.points
      : undefined;
  const heatName = heat?.answer?.label;
  // Its heat may still have places, or a note that says why it has none.
  const noHeat =
    heat === null || (heat.answer?.points.length === 0 && heat.note === "");
  const wide = props.width === "full";
  return (
    <div className="flex min-w-0 flex-col gap-3" data-map>
      <div className="flex flex-wrap items-center gap-3 empty:hidden">
        {places.length > 0 &&
          (still ? (
            <p className="text-meta font-medium text-ink">
              {place?.name ?? "Everywhere"}
            </p>
          ) : (
            <PlacePicker
              places={places}
              counts={counts}
              hasPoints={answer.points.length > 0}
              value={place?.name ?? EVERYWHERE}
              onPlace={onPlace}
            />
          ))}
        {!still && choices.length > 1 && (
          // A metric's name is long, so on a phone the choice is a select
          // rather than a row that scrolls out of sight.
          <MetricSelect
            label="Show"
            meaning={choices.find(({ value }) => value === chosen)?.meaning}
            labelClass={`flex min-w-0 max-w-full items-center gap-2 text-meta text-ink-secondary ${choices.length > 3 ? "" : "sm:hidden"}`}
            className="min-w-0 max-w-full"
            value={chosen}
            onChange={(event) => {
              pick(event.target.value);
            }}
          >
            {choices.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.name}
              </option>
            ))}
          </MetricSelect>
        )}
        {!still && choices.length > 1 && choices.length <= 3 && (
          <div
            role="group"
            aria-label="Show"
            className="mb-segmented max-w-full flex-wrap max-sm:hidden"
          >
            {choices.map((entry) => (
              <button
                key={entry.value}
                type="button"
                aria-pressed={chosen === entry.value}
                onClick={() => {
                  pick(entry.value);
                }}
              >
                <Explained meaning={entry.meaning}>{entry.name}</Explained>
              </button>
            ))}
          </div>
        )}
        {!still && views.length > 1 && (
          <div
            role="group"
            aria-label="View"
            className="mb-segmented max-w-full flex-wrap"
          >
            {views.map((each) => (
              <button
                key={each}
                type="button"
                aria-pressed={view === each}
                onClick={() => {
                  setView(each);
                }}
              >
                {VIEW_NAMES[each]}
              </button>
            ))}
          </div>
        )}
        {!still && answer.points.length > 0 && (
          <DownloadCsv csv={csv ? (answer.csv ?? undefined) : undefined} />
        )}
      </div>
      {choices.length > 1 && (
        <PictureChoice>
          {choices.find(({ value }) => value === chosen)?.name}
        </PictureChoice>
      )}
      {answer.points.length === 0 ? (
        answer.data.rows.length > 0 ? (
          <BlockEmpty>{NO_PLACES}</BlockEmpty>
        ) : (
          <BlockEmpty
            filtered
            dated={answer.dated}
            nothing={choices.length === 1 && noHeat}
          />
        )
      ) : (
        <div
          className={
            wide
              ? "grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]"
              : "flex min-w-0 flex-col gap-4"
          }
        >
          <div className="flex min-w-0 flex-col gap-2">
            <div
              className={
                halves.length > 1
                  ? "grid min-w-0 gap-3 md:grid-cols-2"
                  : "min-w-0"
              }
            >
              {halves.map((half) => (
                <figure key={half.name} className="flex min-w-0 flex-col gap-1">
                  {halves.length > 1 && (
                    <figcaption className="text-meta text-ink-secondary">
                      {half.name}
                    </figcaption>
                  )}
                  <Suspense
                    fallback={
                      // A page is not settled, so not exported, while its map's code loads.
                      <div data-custom-settled="pending">
                        <Loading what="the map" />
                      </div>
                    }
                  >
                    <MapChart
                      points={half.points}
                      view={view}
                      colour={colour}
                      sized={answer.amount}
                      scale={scale}
                      fit={fit}
                      categories={categories}
                      values={values}
                      metric={answer.label}
                      format={text}
                      label={`${answer.label} by place, ${half.name.toLowerCase()}. The points in view are listed ${wide ? "beside" : "below"} the map.`}
                      onBounds={half.onBounds}
                      onSelect={select}
                      roam={roam}
                      onRoam={onRoam}
                      heat={half.onBounds === undefined ? undefined : heated}
                    />
                  </Suspense>
                </figure>
              ))}
            </div>
            {heat !== null &&
              heatName !== undefined &&
              heat.answer !== undefined &&
              heat.answer.points.length > 0 && (
                <HeatSwitch
                  name={heatName}
                  shown={heat.shown}
                  onShown={heat.onShown}
                  still={still}
                />
              )}
          </div>
          <PointList
            points={inView}
            capped={answer.capped}
            still={still}
            link={still ? undefined : inputs.link}
            metric={answer.label}
            text={text}
          />
        </div>
      )}
      {notes !== "" && (
        <p className="text-meta text-ink-secondary" data-map-note>
          {notes}
        </p>
      )}
    </div>
  );
}
