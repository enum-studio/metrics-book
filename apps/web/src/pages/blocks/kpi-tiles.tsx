import { KindLink, useOpens } from "../../shell/ui";
import {
  changeRoundsToZero,
  changeText,
  differenceRoundsToZero,
  percentFormat,
  pointsText,
  formatDifference,
  formatStatus,
  formatValue,
  relativeChange,
  type NumberBrand,
} from "@metrics-book/charts";
import {
  appliesNotText,
  partNames,
  tilesBreakDown,
  tilesUndated,
} from "@metrics-book/charts/page-queries";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  hoveredIndex,
  useHoveredPoint,
  type SeriesScope,
} from "../../charts/hover-sync";
import { changeArrow, judgeChange } from "../../charts/change";
import { compactValue } from "../../charts/compact-value";
import {
  isUnfinished,
  lastToDate,
  withToDate,
  type ToDate,
} from "../../charts/to-date";
import { ReportLine } from "./deferred";
import { arriveMorph, morphKey, startMorph } from "../../charts/morph";
import { vars } from "../../shell/css-vars";
import { calendarDate } from "../../shell/dates";
import { brandQuery, type Brand } from "../../shell/brand";
import { Explained } from "../../shell/explained";
import { isLocked } from "../../shell/states";
import { Hint } from "../../shell/hint";
import { readable } from "../../shell/text";
import {
  HEADLINE_STATUS,
  StatusChip,
  showsFigure,
  StatusChangeLine,
  statusChange,
} from "../../shell/status-chip";
import { AppliesHereContext } from "../applies-here";
import type { MetricRef } from "../data";
import { usePageNameOf } from "../value-names";
import { LiveSideContext } from "./live-side";
import {
  filtersFor,
  metricKey,
  changeBase,
  sparkRanges,
  type PageFilters,
} from "../filters";
import {
  changeUntil,
  nothingOfItsOwn,
  NOTHING_COMPLETE,
  planUntil,
} from "../ends-apart";
import { HintsDrawn } from "../hint";
import { useMeanings } from "../meanings";
import { useBlockViews, usePicturedViews } from "../block-choices";
import { partSource, useBlockRead, type PartSource } from "../page-read";
import { TileReach, useReach, useReachClaim } from "../reach";
import { Presenting, PreviewIdentity } from "../preview-context";
import { usePdfLayout, usePrintMode } from "../print-mode";
import { ShellFiltersContext } from "./shell-filters";
import { otherPageSearch } from "../../url-state";
import { tileLinkSearch, type TileLink } from "./tile-link";
import {
  usePageMetricDescriptors,
  usePageMetricRead,
  type PageMetricRead,
  usePageViewer,
  usePageViewerFailure,
  type PageViewer,
} from "../viewer";
import {
  comparisonSparkQuery,
  pairSpark,
  tileGroupQuery,
  tileQuery,
  type Point,
  type TileSummary,
  figureAbout,
} from "./data";
import {
  BreakdownToggle,
  SectionBreakdowns,
  TileBreakdown,
  useTileBreakdowns,
  type TileBreakdownState,
} from "./breakdown";
import { BlockEmpty, BlockFailure, FilteredNoData } from "./state";
import "./tiles.css";
import { perRowProps } from "./tiles-per-row";
import "./tiles-per-row.css";
import { CsvInPlace, useCsvLines } from "./block-csv";
import { completeColumns } from "./csv";
import { SeeRowsButton } from "../../rows/number";
import { pageTarget } from "../../rows/open";
import { metricRefs, type BlockProps, type Parameter } from "./types";
import { BlockSkeleton } from "./skeleton";

export const tileData = (
  metric: MetricRef,
  props: BlockProps,
  descriptor?: PageMetricRead,
  source?: PartSource,
  deferComparisonSpark = false,
) =>
  tileQuery(
    metric,
    props.filters,
    props.parameter,
    props.inputs.sparkline === true,
    descriptor,
    source,
    deferComparisonSpark,
    tilesUndated(props.inputs),
  );

/**
 * What a tile's change means, in one sentence: the change on the comparison
 * period's value and, when the tile has both periods' weekly points, the
 * week the two differed most.
 */
export function changeHint({
  value,
  comparison,
  compare,
  format,
  brand,
  until,
  spark = [],
  previousSpark = [],
}: {
  value: number;
  comparison: number;
  compare: PageFilters["compare"];
  format: string | null;
  brand: NumberBrand;
  /** The day the change runs to, where the tile's number holds more (`changeUntil`). */
  until?: string | undefined;
  spark?: readonly Point[];
  previousSpark?: readonly Point[];
}) {
  const when = `${
    compare === "prior_year"
      ? "in the same period last year"
      : "in the previous period"
  }${until === undefined ? "" : `, ${until}`}`;
  const delta = value - comparison;
  const before = formatValue(comparison, format, brand);
  const percent = relativeChange(value, comparison);
  const direction = delta > 0 ? "Up" : "Down";
  // A rate moves in points, as the tile's own change says.
  const amount = (change: number, signDisplay: "never" | "exceptZero") =>
    percentFormat(format)
      ? pointsText(change, format, { ...brand, signDisplay })
      : formatDifference(change, format, { ...brand, signDisplay });
  // "Level with" follows the tile's verdict: the percent decides when there is
  // one. An amount that rounds to zero beside a percent that does not is said
  // in the percent.
  const lead = changeRoundsToZero(delta, percent, format, brand)
    ? `Level with ${before} ${when}.`
    : percent !== null && differenceRoundsToZero(delta, format, brand)
      ? `${direction} ${formatValue(Math.abs(percent), "0.0%", brand)} on ${before} ${when}.`
      : `${direction} ${amount(delta, "never")} on ${before} ${when}.`;
  let gap: { date: string; difference: number } | null = null;
  for (const [index, point] of spark.entries()) {
    const earlier = previousSpark[index]?.value;
    if (point.value === null || earlier === null || earlier === undefined)
      continue;
    const difference = point.value - earlier;
    if (gap === null || Math.abs(difference) > Math.abs(gap.difference))
      gap = { date: point.date, difference };
  }
  if (gap === null || gap.difference === 0) return lead;
  return `${lead} The biggest gap was the week of ${calendarDate(gap.date, "week")}, ${amount(gap.difference, "exceptZero")}.`;
}

/** A value short enough for a narrow tile: the chart's own helper, kept here for its users. */
export { compactValue };

/** The number settings, and the look when the brand is known: how a change line reads. */
type TileBrand = NumberBrand & Partial<Pick<Brand, "components">>;

/** The tiles sit in a dashboard's grid, where the look's pill change is drawn. */
const DashboardTiles = createContext(false);

/** How many of a block's tiles are left out, by the block, for the row they share. */
const LeftOutTiles = createContext<
  ((block: string, count: number) => void) | undefined
>(undefined);

/** What heads the file of a page's tiles. */
const tileHeadings = (page: PageFilters) => [
  "metric",
  "value",
  "comparison",
  ...completeColumns(page).headings,
];

/** How many tiles stand in one row: the section's, else the layout's. */
export const TilesPerRow = createContext(4);

/**
 * The row that adjacent blocks' tiles share on a dashboard. Its layout goes by
 * how many tiles it draws, so those left out are not counted.
 */
export function DashboardRow({
  metrics,
  className,
  children,
}: {
  /** The class of the row's one block, whose own box the row dissolves. */
  className?: string | undefined;
  metrics: number;
  children: ReactNode;
}) {
  const [left, setLeft] = useState<ReadonlyMap<string, number>>(new Map());
  const report = useCallback((block: string, count: number) => {
    setLeft((held) =>
      (held.get(block) ?? 0) === count ? held : new Map(held).set(block, count),
    );
  }, []);
  const out = [...left.values()].reduce((sum, count) => sum + count, 0);
  const perRow = useContext(TilesPerRow);
  return (
    <div
      // The count rules are for four in a row (dashboard.css).
      data-metric-count={perRow === 4 ? metrics - out : undefined}
      {...perRowProps(perRow, metrics - out)}
      className={
        className === undefined
          ? "dashboard-metrics col-span-full"
          : `dashboard-metrics col-span-full ${className}`
      }
    >
      <DashboardTiles.Provider value={true}>
        <LeftOutTiles.Provider value={report}>{children}</LeftOutTiles.Provider>
      </DashboardTiles.Provider>
    </div>
  );
}

function Tile({
  metric,
  props,
  brand,
  viewer,
  source,
  waiting = false,
  unfold,
  order,
  leave,
}: {
  metric: MetricRef;
  props: BlockProps;
  brand: TileBrand;
  viewer: PageViewer | null | undefined;
  /** The tile's place in its block. */
  order: number;
  /** The tile's parts in the page read, when the page has one. */
  source?: PartSource;
  /** The page read has not started: nothing to read yet. */
  waiting?: boolean;
  unfold: Unfold;
  /** Says that the tile is left out, by its label, or null that it is drawn. */
  leave: (order: number, label: string | null) => void;
}) {
  const descriptor = usePageMetricRead(viewer, metric);
  const deferComparison =
    source?.read.deferKpiComparisons === true &&
    props.inputs.sparkline === true;
  const query = tileData(
    metric,
    props,
    descriptor ?? undefined,
    source,
    deferComparison,
  );
  const { data, error } = useQuery(
    descriptor === null || waiting ? { ...query, enabled: false } : query,
  );
  const appliesHere = useContext(AppliesHereContext);
  // Only a tile that read no number is left out, so none can be hidden by it.
  // One whose metric has no date was never read and says nothing.
  const applies =
    metric.applies !== undefined &&
    descriptor !== null &&
    error === null &&
    data?.value === null &&
    data.comparison === null &&
    data.data.current.unread === undefined &&
    data.data.current.masked === undefined &&
    data.data.comparison?.masked === undefined
      ? appliesHere(metric.applies)
      : "unsaid";
  const left = applies === "no" ? (data?.label ?? null) : null;
  useLayoutEffect(() => {
    leave(order, left);
    return () => {
      leave(order, null);
    };
  }, [leave, order, left]);
  if (left !== null) return null;
  return (
    <TileView
      metric={metric}
      filters={props.filters}
      parameter={props.parameter}
      comparisonRead={
        deferComparison && descriptor !== null
          ? comparisonSparkQuery(source)
          : undefined
      }
      latest={tilesUndated(props.inputs)}
      data={descriptor === null || applies === "waiting" ? undefined : data}
      error={descriptor === null ? null : error}
      brand={brand}
      unfold={unfold}
      order={order}
    />
  );
}

/** What a tile unfolds into, and whether it does now. */
type Unfold = {
  breakdown?: TileBreakdownState;
  shown: boolean;
};

/** Which number a locked tile would show: without it the tile is anonymous. */
function LockedName({ metric }: { metric: MetricRef }) {
  const descriptors = usePageMetricDescriptors(usePageViewer(true));
  return (
    <p data-kpi-label className="mb-kpi-label">
      {metric.heading ??
        descriptors?.[`${metric.dataset}.${metric.metric}`]?.label ??
        readable(metric.metric)}
    </p>
  );
}

/**
 * Where a tile's number goes: the page its link names, with the same group as
 * the number. None in a file, a preview, print or Present, and none until the
 * shell's filters are known.
 */
function useNumberLink(
  link: TileLink | undefined,
  filters: PageFilters,
  parameter: Parameter,
) {
  const file = useContext(PreviewIdentity) !== undefined;
  const print = usePrintMode() !== null;
  const pdf = usePdfLayout();
  const presenting = useContext(Presenting);
  const offered = link !== undefined && !file && !print && !pdf && !presenting;
  const shell = useContext(ShellFiltersContext);
  if (!offered || shell === undefined) return null;
  const search = tileLinkSearch(link, shell, filters, parameter?.value ?? null);
  return search === null ? null : { link, search };
}

function TileView({
  metric,
  filters: page,
  parameter,
  data,
  error,
  brand,
  comparisonRead,
  unfold: { breakdown, shown },
  order,
  latest = false,
}: {
  order: number;
  /** The block reads without the page's period: the figure is the latest. */
  latest?: boolean;
  metric: MetricRef;
  filters: PageFilters;
  parameter: Parameter;
  data?: TileSummary;
  comparisonRead?: ReturnType<typeof comparisonSparkQuery>;
  error: unknown;
  brand: TileBrand;
  unfold: Unfold;
}) {
  // A tile's change ends on its own metric's last complete day.
  const filters = useMemo(
    () => filtersFor(page, [metricKey(metric)]),
    [page, metric],
  );
  const nameOf = usePageNameOf();
  const reach = useReach();
  // The file keeps the stored value, as a table's does.
  const complete = completeColumns(page);
  useCsvLines(
    tileHeadings(page),
    data === undefined || error !== null
      ? null
      : [
          [
            data.label,
            data.value,
            data.comparison,
            ...complete.cells(data.whole, filters.whole),
          ],
          ...(shown && breakdown?.state === "parts"
            ? breakdown.parts.map((part) => [
                `${data.label}: ${part.category}`,
                part.value,
                null,
                ...complete.cells(),
              ])
            : []),
        ],
    order,
  );
  const key = morphKey(metric.dataset, metric.metric);
  // Nobody points at a week of an export or a preview.
  const previewed = useContext(PreviewIdentity) !== undefined;
  const drawn = useContext(HintsDrawn) && !previewed;
  const meaning = useMeanings(usePageViewer(true)).metric(
    metric.dataset,
    metric.metric,
    readable(metric.metric),
  );
  // Without a page to open, the tile is no link and its name is a button.
  const unlinked = !useOpens("metric", {
    dataset: metric.dataset,
    name: metric.metric,
  });
  const link = useRef<HTMLAnchorElement>(null);
  const opens = useNumberLink(metric.link, filters, parameter);
  const hintId = useId();
  const hover = useHoveredPoint();
  const { period, range, steppedBack, compare, weekStarts, soFar, through } =
    filters;
  // A tile's sparkline is weekly over the weeks the page's range holds whole
  // once it is over.
  const { range: weekRange } = useMemo(
    () =>
      sparkRanges({
        period,
        range,
        steppedBack,
        comparison: filters.comparison,
        compare,
        weekStarts,
        soFar,
      }),
    [
      period,
      range,
      steppedBack,
      filters.comparison,
      compare,
      weekStarts,
      soFar,
    ],
  );
  const { start, end } = weekRange;
  const scope = useMemo<SeriesScope>(
    () => ({ grain: "week", range: { start, end } }),
    [start, end],
  );
  const loaded = data !== undefined && error === null;
  // Back from its metric page: the header's name moves into this tile.
  useLayoutEffect(() => {
    if (loaded) arriveMorph(key, link.current);
  }, [key, loaded]);
  const spark = data?.spark ?? [];
  const at = hoveredIndex(
    hover,
    scope,
    spark.map((point) => point.date),
  );
  const weeks = data?.spark;
  const toDate = useMemo(
    () =>
      lastToDate(weeks ?? [], "week", {
        period,
        range,
        steppedBack,
        soFar,
        through,
      }),
    [weeks, period, range, steppedBack, soFar, through],
  );
  const [pointer, setPointer] = useState(false);
  const [focused, setFocused] = useState(false);
  const inspecting = pointer || focused || at !== null;
  // Keep the detail read on this page while the pointer moves between weeks.
  // Leaving the page cancels it; another focus in this generation reuses it.
  const comparisons = comparisonRead
    ? [
        {
          ...comparisonRead,
          enabled: comparisonRead.enabled === true && loaded && inspecting,
        },
      ]
    : [];
  const [weekly] = useQueries({ queries: comparisons });
  const inspectionEvents =
    comparisonRead === undefined
      ? {}
      : {
          onPointerEnter: () => {
            setPointer(true);
          },
          onPointerLeave: () => {
            setPointer(false);
          },
          onFocus: () => {
            setFocused(true);
          },
          onBlur: () => {
            setFocused(false);
          },
        };
  if (error !== null)
    return (
      <div data-kpi-tile className="mb-kpi">
        {isLocked(error) && <LockedName metric={metric} />}
        <BlockFailure error={error} />
      </div>
    );
  if (data === undefined)
    return (
      <div data-kpi-tile className="mb-kpi" {...inspectionEvents}>
        <BlockSkeleton what="the metric" shape="tile" />
      </div>
    );
  const { label, governed, format, direction } = data;
  const about =
    governed === undefined ? undefined : figureAbout(governed, metric, nameOf);
  // A comparison read on inspection is raw: it is paired with the weeks here.
  const previousSpark =
    weekly?.data === undefined
      ? (data.previousSpark ?? [])
      : pairSpark(spark, weekly.data, filters).previousSpark;
  const atPoint = at === null ? undefined : spark[at];
  const lastPoint = spark.at(-1);
  const weekOf = ({ date }: Point) =>
    `Week of ${withToDate(calendarDate(date, "week"), date, toDate)}`;
  const value = atPoint === undefined ? data.value : atPoint.value;
  // The change is of the complete days, where the number holds more.
  const base = changeBase(data);
  // A tile that draws no change of its own has no room for a week's: one
  // without a comparison, or with a status that the comparison does not have.
  const changes =
    base !== null &&
    data.comparison !== null &&
    (formatStatus(data.value, format) === null ||
      statusChange(base, data.comparison, format, filters.compare, brand) !==
        null);
  const comparison =
    at === null
      ? data.comparison
      : // A week with an unfinished day is not set against a whole one.
        changes && !(atPoint && isUnfinished(atPoint.date, toDate))
        ? (previousSpark[at]?.value ?? null)
        : null;
  const changed = value !== null && comparison !== null;
  const reading = { format, direction, compare: filters.compare, brand };
  const until = changeUntil(filters, brand.locale);
  // Set against a plan, the number itself ends on that day.
  const ends = planUntil(filters, brand.locale);
  // The latest figure compares with nothing, whatever its source.
  const nothing =
    !latest && ends === undefined && nothingOfItsOwn(filters, page);
  // A limited figure says so behind its (?), and on the tile where nobody can
  // open one: its label alone could read as the whole metric. A renamed one
  // names its metric with the change's sentence.
  const limited = metric.where !== undefined;
  // Pointing at a name with a meaning opens the metric's name itself.
  const renamed = limited || meaning !== undefined ? undefined : about;
  const hint =
    base !== null && data.comparison !== null
      ? changeHint({
          value: base,
          comparison: data.comparison,
          compare: filters.compare,
          format,
          brand,
          until,
          spark: spark.filter(({ date }) => !isUnfinished(date, toDate)),
          previousSpark,
        })
      : null;
  // Pointing at a week with nothing to compare leaves the line out.
  const described =
    (changed && hint !== null) ||
    renamed !== undefined ||
    meaning !== undefined;
  const describedBy = described ? hintId : undefined;
  const name = (
    <p data-kpi-label data-morph="name" className="mb-kpi-label">
      <Explained meaning={meaning} alone={unlinked} focus={unlinked} over>
        {label}
      </Explained>
    </p>
  );
  const figures = (
    <div className="kpi-figures">
      <Figures
        {...reading}
        value={value}
        base={at === null ? base : value}
        comparison={comparison}
        until={at === null ? until : undefined}
        nothing={at === null && nothing}
      >
        {(described || opens !== null) && (
          <span
            role="tooltip"
            aria-hidden="true"
            aria-busy={weekly?.isFetching || undefined}
            data-kpi-hint
          >
            {/* The link's own name says it to a screen reader. */}
            {opens !== null && (
              <span data-kpi-goes>Open {opens.link.title}</span>
            )}
            <span id={hintId} data-kpi-said>
              {/* The keyboard reads the name's text and the change's in one. */}
              {meaning !== undefined && (
                <span data-kpi-meaning>
                  <span className="explained-title">{meaning.name}</span>{" "}
                  {meaning.text}{" "}
                </span>
              )}
              {renamed !== undefined && (
                <>
                  <span className="block">{renamed}</span>{" "}
                </>
              )}
              {changed && hint}
            </span>
          </span>
        )}
      </Figures>
      {/* While a week is pointed at, the tile's own figures keep their
          room unseen: a tile that changed its height would push the chart
          that names the week from under the pointer. */}
      {at !== null && (
        <Figures
          {...reading}
          value={data.value}
          base={base}
          comparison={data.comparison}
          until={until}
          nothing={nothing}
          unseen
        />
      )}
    </div>
  );
  const aboutLine = (
    <>
      {ends !== undefined && (
        <span
          data-kpi-ends={filters.range.end}
          className="text-meta text-ink-secondary"
        >
          {ends}
        </span>
      )}
      {latest && (
        <span data-kpi-latest className="text-meta text-ink-secondary">
          Latest
        </span>
      )}
      {limited && about !== undefined && (
        <span
          data-figure-about
          data-mb-sealed=""
          data-behind-hint={drawn ? "" : undefined}
          className="text-meta text-ink-secondary wrap-anywhere"
        >
          {about}
        </span>
      )}
    </>
  );
  // The metric's name opens its definition; a tile without a link opens it
  // from all of the tile.
  const definition = (inside: ReactNode) => (
    <KindLink
      kind="metric"
      values={{ dataset: metric.dataset, name: metric.metric }}
      className="kpi-link flex min-w-0 flex-col gap-1 self-stretch"
      aria-describedby={describedBy}
      render={(content) => (
        <Link
          ref={link}
          to="/catalog/metrics/$dataset/$metric"
          params={{ dataset: metric.dataset, metric: metric.metric }}
          data-kpi-link
          aria-describedby={describedBy}
          className="kpi-link flex min-w-0 flex-col gap-1 self-stretch"
          onClick={(event) => {
            if (
              event.defaultPrevented ||
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            startMorph(key, event.currentTarget);
          }}
        >
          {content}
        </Link>
      )}
    >
      {inside}
    </KindLink>
  );
  return (
    <div
      data-kpi-tile
      data-hero={data.hero === true ? "" : undefined}
      data-at={atPoint === undefined ? undefined : ""}
      className="mb-kpi relative"
      {...inspectionEvents}
    >
      {opens === null ? (
        definition(
          <>
            {name}
            {figures}
            {aboutLine}
          </>,
        )
      ) : (
        <>
          {definition(name)}
          {/* The number opens what it counts; the name still opens its
              definition. A link holds no other link, so they are two. */}
          <Link
            to="/pages/$"
            params={{ _splat: opens.link.page }}
            search={(previous) => ({
              ...otherPageSearch(previous),
              ...opens.search,
            })}
            aria-describedby={describedBy}
            data-kpi-opens
            className="kpi-link flex min-w-0 flex-col gap-1 self-stretch"
          >
            {/* Before the figures, not an aria-label, which would hide them
                from a screen reader. */}
            <span className="sr-only">{`Open ${opens.link.title}: ${label}`}</span>
            {figures}
            <ChevronRight
              size={16}
              strokeWidth={2}
              aria-hidden="true"
              className="kpi-opens-mark"
            />
          </Link>
          {aboutLine}
        </>
      )}
      <TileReach name={label} entries={reach(metric.dataset, metric.metric)} />
      {lastPoint !== undefined && drawn && (
        // Its room is kept while no week is pointed at: a tile that grew
        // would push the chart that names the week from under the pointer.
        <span data-kpi-week className="text-meta text-ink-secondary">
          <span aria-hidden="true">{weekOf(lastPoint)}</span>
          {atPoint !== undefined && <span data-kpi-at>{weekOf(atPoint)}</span>}
        </span>
      )}
      {weekly?.error != null && <BlockFailure error={weekly.error} />}
      {data.value === null && <FilteredNoData />}
      {spark.length > 1 && (
        <Sparkline
          spark={spark}
          label={label}
          format={format}
          brand={brand}
          toDate={toDate}
        />
      )}
      {/* The rows behind a number are the period's: a figure of every date
          has none the page can name exactly. */}
      {data.value !== null && !latest && (
        <SeeRowsButton
          target={pageTarget(metric, { label, filters, parameter })}
        />
      )}
      <span className="tile-csv">
        <CsvInPlace />
      </span>
      {limited && about !== undefined && drawn && (
        <div className="tile-hint">
          <Hint about={label} description={about}>
            {about}
          </Hint>
        </div>
      )}
      {breakdown !== undefined && (
        <TileBreakdown
          breakdown={breakdown}
          shown={shown}
          label={label}
          total={data.value}
          tags={data.tags ?? []}
          format={format}
          brand={brand}
        />
      )}
    </div>
  );
}

/** A tile's value and its change under it, for its period or for one week. */
function Figures({
  value,
  base = value,
  comparison,
  until,
  nothing = false,
  format,
  direction,
  compare,
  brand,
  unseen = false,
  children,
}: Pick<TileSummary, "value" | "comparison" | "format" | "direction"> & {
  /** The value the change is worked out from (`changeBase`): `value` unless it holds an unfinished day. */
  base?: number | null;
  /** The day the change runs to, where that is not the value's (`changeUntil`). */
  until?: string | undefined;
  /** The number's own source is behind, so there is no change to show (`nothingOfItsOwn`). */
  nothing?: boolean;
  compare: PageFilters["compare"];
  brand: TileBrand;
  /** Only keeps its room. */
  unseen?: boolean;
  children?: ReactNode;
}) {
  const dashboard = useContext(DashboardTiles);
  const delta = base !== null && comparison !== null ? base - comparison : null;
  const percent =
    delta !== null && comparison !== null && comparison !== 0
      ? delta / Math.abs(comparison)
      : null;
  // A rate against a rate moves in points: "-7%" beside "42%" reads as 35%.
  const points =
    delta !== null &&
    brand.components?.kpi_tiles.change === "inline" &&
    percentFormat(format);
  const result =
    delta === null
      ? null
      : judgeChange({
          change: delta,
          relative: percent,
          points,
          format,
          direction,
          brand,
        });
  // The kit colours a change by its outcome; flat or no direction stays secondary.
  const outcome =
    result === "better" || result === "worse" ? result : undefined;
  // A value with a status shows it at the headline, and its change muted
  // beneath, in words (with the figure first when the section shows one): the
  // status alone carries the colour.
  const status = formatStatus(value, format);
  const quietChange =
    status === null
      ? null
      : statusChange(base, comparison, format, compare, brand);
  const full = value === null ? "No value" : formatValue(value, format, brand);
  const compact = value === null ? null : compactValue(value, format, brand);
  return (
    <div
      aria-hidden={unseen || undefined}
      className={`flex min-w-0 flex-col gap-1 ${unseen ? "invisible" : ""}`}
    >
      <p
        ref={vars({ "--value-length": String(full.length) })}
        data-kpi-value
        data-kpi-missing={value === null ? "" : undefined}
        title={compact === null ? undefined : full}
        data-headline={status === null ? undefined : HEADLINE_STATUS}
        className="mb-kpi-value"
      >
        <StatusChip status={status} figure={showsFigure(value, format)}>
          {compact === null ? (
            full
          ) : (
            <>
              <span data-value-full>{full}</span>
              <span data-value-compact aria-hidden="true">
                {compact}
              </span>
            </>
          )}
        </StatusChip>
      </p>
      {status !== null ? (
        quietChange !== null && (
          <p data-kpi-change data-kpi-status-change className="mb-change">
            <StatusChangeLine change={quietChange} />
            {until !== undefined && (
              <>
                {" "}
                <span data-kpi-until>{until}</span>
              </>
            )}
          </p>
        )
      ) : delta !== null && brand.components?.kpi_tiles.change === "inline" ? (
        // The brand's inline change: the arrow and the figure in the
        // verdict's colour, then what it is measured against.
        <p
          data-kpi-change
          data-kpi-inline
          data-verdict={result ?? "none"}
          data-outcome={outcome}
          className="mb-change"
        >
          <span>
            {changeArrow(delta, result)}
            {points
              ? pointsText(delta, format, brand)
              : percent !== null
                ? changeText(percent, brand)
                : formatDifference(delta, format, {
                    ...brand,
                    // A flat change has no sign: never "-€0.00".
                    signDisplay: result === "flat" ? "never" : "exceptZero",
                  })}
          </span>{" "}
          <span data-kpi-against className="text-ink-muted">
            {compare === "prior_year" ? "vs last year" : "vs prior period"}
            {until !== undefined && `, ${until}`}
          </span>
          {result !== null && result !== "flat" && (
            <span data-kpi-verdict>{` ${result}`}</span>
          )}
        </p>
      ) : delta !== null ? (
        <p
          data-kpi-change
          data-verdict={result ?? "none"}
          data-outcome={outcome}
          className={dashboard ? "mb-change pill" : "mb-change"}
        >
          {/* Two parts, each kept on one line: a narrow tile wraps
                between them, never inside one. */}
          <span>
            {changeArrow(delta, result)}
            {formatDifference(delta, format, {
              ...brand,
              signDisplay: "never",
            })}
          </span>
          {percent !== null && (
            <>
              {" "}
              <span>{`(${formatValue(Math.abs(percent), "0.0%", brand)})`}</span>
            </>
          )}
          {until !== undefined && (
            <>
              {" "}
              <span data-kpi-until className="text-ink-muted">
                {until}
              </span>
            </>
          )}
          {result !== null && result !== "flat" && (
            <span data-kpi-verdict>{` ${result}`}</span>
          )}
        </p>
      ) : nothing ? (
        <p data-kpi-nothing className="mb-change text-ink-muted">
          {NOTHING_COMPLETE}
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** The tile's weekly line, drawn again only when its points change, not on every hover. */
function Sparkline({
  spark,
  label,
  format,
  brand,
  toDate,
}: {
  spark: readonly Point[];
  label: string;
  format: string | null;
  brand: NumberBrand;
  toDate?: ToDate;
}) {
  const categories = useMemo(() => spark.map((point) => point.date), [spark]);
  const lines = useMemo(
    () => [{ name: label, values: spark.map((point) => point.value) }],
    [label, spark],
  );
  return (
    <ReportLine
      sparkline
      dotLonePoints
      categories={categories}
      lines={lines}
      format={format}
      brand={brand}
      label={`${label} over the period`}
      dateGrain="week"
      toDate={toDate}
    />
  );
}

function GroupedTiles({
  metrics,
  props,
  brand,
  viewer,
  unfold,
}: {
  metrics: MetricRef[];
  props: BlockProps;
  brand: TileBrand;
  viewer: PageViewer | null | undefined;
  unfold: (index: number) => Unfold;
}) {
  const descriptors = usePageMetricDescriptors(viewer);
  const tiles = useQuery({
    ...tileGroupQuery(
      metrics,
      props.filters,
      props.parameter,
      props.inputs.sparkline === true,
      viewer ?? "anonymous",
      descriptors === undefined
        ? undefined
        : metrics.map(
            ({ dataset, metric }) =>
              descriptors[`${dataset}.${metric}`] ?? null,
          ),
      tilesUndated(props.inputs),
    ),
    enabled: viewer != null,
  });
  if (viewer == null)
    return (
      <BlockSkeleton what="the tiles" shape="tiles" inputs={props.inputs} />
    );
  return metrics.map((metric, index) => (
    <TileView
      key={`${String(index)} ${metric.dataset}.${metric.metric}`}
      metric={metric}
      filters={props.filters}
      parameter={props.parameter}
      data={tiles.data?.[index]?.data}
      error={tiles.data?.[index]?.error ?? tiles.error}
      brand={brand}
      unfold={unfold(index)}
      order={index}
      latest={tilesUndated(props.inputs)}
    />
  ));
}

/** The metrics' values over the period, against the comparison, in the look's layout. */
export default function KpiTiles(props: BlockProps) {
  // Each tile has its own mark.
  useReachClaim();
  const { data: brand, error: brandError } = useQuery(brandQuery);
  const previewIdentity = useContext(PreviewIdentity);
  const viewer = usePageViewer(true);
  const viewerFailure = usePageViewerFailure();
  const read = useBlockRead();
  const metrics = metricRefs(props.inputs.metrics);
  // On the dashboard's shared row, the row says how many stand in one.
  const shared = useContext(DashboardTiles);
  const perRow = useContext(TilesPerRow);
  // A section's toggle unfolds all of its tiles; a block no section holds,
  // such as one in a person's space, draws its own.
  const section = useContext(SectionBreakdowns);
  const [own, setOwn] = useState(false);
  const pictured = usePicturedViews("kpi_tiles");
  const shown =
    pictured === undefined ? (section ?? own) : pictured.unfolded === "1";
  useBlockViews("kpi_tiles", {
    unfolded: shown && tilesBreakDown(props.inputs) ? "1" : undefined,
  });
  const breakdowns = useTileBreakdowns(props, viewer, shown);
  const unfold = (index: number): Unfold => ({
    breakdown: breakdowns[index],
    shown,
  });
  const [leftOut, setLeftOut] = useState<ReadonlyMap<number, string>>(
    new Map(),
  );
  const leave = useCallback((order: number, label: string | null) => {
    setLeftOut((held) => {
      if ((held.get(order) ?? null) === label) return held;
      const next = new Map(held);
      if (label === null) next.delete(order);
      else next.set(order, label);
      return next;
    });
  }, []);
  const { useLiveTiles } = useContext(LiveSideContext);
  const live = useLiveTiles(
    props.inputs.live,
    props.parameter,
    tileHeadings(props.filters).length,
  );
  const block = useId();
  const report = useContext(LeftOutTiles);
  const count = leftOut.size + live.absent;
  useLayoutEffect(() => {
    report?.(block, count);
    return () => report?.(block, 0);
  }, [report, block, count]);
  if (metrics.length === 0)
    return <BlockEmpty>This block names no metric.</BlockEmpty>;
  // What is left out is said while the tiles load or fail too.
  const without = (state: ReactNode) => (
    <>
      {state}
      {live.under}
    </>
  );
  if (brandError !== null) return without(<BlockFailure error={brandError} />);
  if (viewer === null && viewerFailure !== null)
    return without(<BlockFailure error={viewerFailure} />);
  if (brand === undefined)
    return without(
      <BlockSkeleton what="the tiles" shape="tiles" inputs={props.inputs} />,
    );
  const layout = brand.components.kpi_tiles.layout;
  const row = (
    <div
      {...(shared
        ? {}
        : perRowProps(
            perRow,
            metrics.length - leftOut.size + live.tiles.length,
          ))}
      className="mb-kpi-row"
      data-layout={layout}
      hidden={leftOut.size === metrics.length && live.tiles.length === 0}
    >
      {section === undefined && tilesBreakDown(props.inputs) && (
        <div data-tools data-own-toggle>
          <BreakdownToggle
            shown={own}
            toggle={() => {
              setOwn(!own);
            }}
          />
        </div>
      )}
      {read !== undefined ? (
        // The page read merges what one query can answer: each tile reads its own parts.
        metrics.map((metric, index) => (
          <Tile
            key={`${String(index)} ${metric.dataset}.${metric.metric}`}
            metric={metric}
            props={props}
            brand={brand}
            viewer={viewer}
            source={partSource(read ?? undefined, partNames.tile(index))}
            waiting={read === null}
            unfold={unfold(index)}
            order={index}
            leave={leave}
          />
        ))
      ) : previewIdentity === undefined &&
        props.inputs.query_together === true &&
        metrics.length > 1 &&
        !metrics.some(({ applies }) => applies !== undefined) ? (
        <GroupedTiles
          metrics={metrics}
          props={props}
          brand={brand}
          viewer={viewer}
          unfold={unfold}
        />
      ) : (
        metrics.map((metric, index) => (
          <Tile
            key={`${String(index)} ${metric.dataset}.${metric.metric}`}
            metric={metric}
            props={props}
            brand={brand}
            viewer={viewer}
            unfold={unfold(index)}
            order={index}
            leave={leave}
          />
        ))
      )}
      {live.tiles}
    </div>
  );
  return (
    <>
      {row}
      {leftOut.size > 0 && (
        <p
          data-tiles-left-out
          className="tiles-left-out text-meta text-ink-muted"
        >
          {appliesNotText(
            metrics.flatMap((_, index) => leftOut.get(index) ?? []),
          )}
        </p>
      )}
      {live.under}
    </>
  );
}
