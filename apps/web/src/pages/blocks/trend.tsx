import {
  changeText,
  formatValue,
  relativeChange,
  type NumberBrand,
} from "@metrics-book/charts";
import { figureId } from "@metrics-book/charts/block-view";
import {
  figureAql,
  partNames,
  trendTabPlanned,
} from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { ChartLine, Plus, Table } from "lucide-react";
import { useNavigate, useLocation } from "@tanstack/react-router";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { SeriesScope } from "../../charts/hover-sync";
import { verdict, type Direction } from "../../charts/change";
import { isUnfinished, lastToDate, type ToDate } from "../../charts/to-date";
import { periodText } from "../print-mode";
import { ReportLine } from "./deferred";
import type { Marker } from "../../charts/line";
import { pagesSearch } from "../../url-state";
import { brandQuery } from "../../shell/brand";
import { usePageNameOf, type NameOf } from "../value-names";
import { DataRow, DataTable } from "../../shell/data-table";
import { calendarDate } from "../../shell/dates";
import { Explained, type Meaning } from "../../shell/explained";
import { Select } from "../../shell/page";
import { Loading } from "../../shell/states";
import { readable } from "../../shell/text";
import type { MetricRef } from "../data";
import { partSource, useBlockRead, type PartSource } from "../page-read";
import { useMeanings } from "../meanings";
import {
  useBlockView,
  useBlockViews,
  useChosenRead,
  usePicturedViews,
  useTrendStep,
} from "../block-choices";
import { ChosenRead } from "./chosen-read";
import {
  coveredDays,
  noteDays,
  pointDays,
  trendComparisonName,
  trendGrain,
  trendRanges,
  trendSteps,
  withTrendGrain,
  type PageFilters,
  type TrendGrain,
  type TrendRanges,
} from "../filters";
import {
  usePageMetricDescriptors,
  usePageMetricRead,
  type PageMetricRead,
  usePageViewer,
  usePageViewerFailure,
  type SignedInPageViewer,
} from "../viewer";
export { trendGrain } from "../filters";
import {
  annotationsQuery,
  figureAbout,
  trendAnnotations,
  trendQuery,
  type Annotation,
  type Point,
} from "./data";
import { BlockToolsHint } from "../hint";
import { BlockReach } from "../reach";
import { trendCsv } from "./csv";
import { PictureChoice } from "./block-image";
import { DownloadText, useCsvOffered } from "./download-csv";
import { LargeBlock, LargeViewButton, useLargeView } from "./large-view";
import { MetricSelect } from "./metric-select";
import { BlockEmpty, BlockFailure } from "./state";
import {
  NoteSheet,
  useNoteWriter,
  type NoteSheetState,
  type NoteWriter,
} from "./trend-note-sheet";
import { RowsNumber } from "../../rows/number";
import { pageTarget, useRowsOpener, type RowsTarget } from "../../rows/open";
import { metricRefs, type BlockProps, type Parameter } from "./types";

/** The page's filters with the trend's own range and comparison (`trendRanges`), as the page read plans them. */
const trendFilters = (
  filters: PageFilters,
  trend: TrendRanges,
): PageFilters => ({
  ...filters,
  range: trend.range,
  comparison: trend.comparison,
});

export const trendData = (
  metric: MetricRef,
  props: BlockProps,
  trend = trendRanges(props.inputs, props.filters),
  descriptor?: PageMetricRead,
  source?: PartSource,
) =>
  trendQuery(
    metric,
    trendFilters(props.filters, trend),
    props.parameter,
    trend.grain,
    props.inputs.compare !== false,
    descriptor,
    source,
  );

/** The notes on a trend's range: the page's period, or the trend's window. */
export function trendNotesQuery(
  metric: MetricRef,
  filters: PageFilters,
  parameter: Parameter,
  viewer: SignedInPageViewer | null,
  range = filters.range,
) {
  const query = annotationsQuery(metric, { ...filters, range }, parameter);
  return { ...query, queryKey: [...query.queryKey, viewer ?? "anonymous"] };
}

export type TrendView = "chart" | "table";

/**
 * The URL key for one trend block's Chart or Table choice, named by the block's
 * place on the page (section, then block) so two trends over one metric switch
 * on their own and never meet a shell.yml filter. The chart is the default and
 * stays out of the URL.
 */
export const trendViewKey = (place: BlockProps["place"]) =>
  `trend.${String(place?.section ?? 0)}.${String(place?.block ?? 0)}.view`;

/** Where a block is narrow the comparison's value goes first: the change says it too. */
const TREND_GIVE = [2, 3];

/** The trend's points as rows: the value, the comparison period's and the change. */
export function TrendTable({
  label,
  meaning,
  grain,
  current,
  previous,
  comparisonLabel,
  format,
  brand,
  better,
  whole = false,
  keep = false,
  toDate,
  rowsOf = () => null,
}: {
  label: string;
  /** What the metric the label names is. */
  meaning?: Meaning;
  grain: TrendGrain;
  current: readonly Point[];
  previous: readonly Point[];
  comparisonLabel: string;
  format: string | null;
  brand: NumberBrand;
  better: Direction;
  /** Every column at every width, as in the large view. */
  whole?: boolean;
  /** No large view holds the columns a narrow block gives up. */
  keep?: boolean;
  /** The step that holds only part of its days. */
  toDate?: ToDate;
  /** A step's value as a number that opens its rows. */
  rowsOf?: (date: string) => RowsTarget | null;
}) {
  const compared = previous.length > 0;
  return (
    <DataTable
      label={`${label} by ${grain}`}
      matrix
      give={whole ? undefined : compared ? TREND_GIVE : []}
      keep={keep}
      head={[
        "Date",
        {
          label,
          className: "mb-table-num",
          ...(meaning && {
            heading: (
              <Explained alone meaning={meaning}>
                {label}
              </Explained>
            ),
            card: (
              <Explained alone meaning={meaning}>
                {label}
              </Explained>
            ),
          }),
        },
        ...(compared
          ? [
              { label: comparisonLabel, className: "mb-table-num" },
              { label: "Change", className: "mb-table-num" },
            ]
          : []),
      ]}
    >
      {current.map((point, index) => {
        const before = previous[index]?.value ?? null;
        // A step with an unfinished day is not set against a whole one.
        const open = isUnfinished(point.date, toDate);
        const change = open ? null : relativeChange(point.value, before);
        const said = change === null ? null : verdict(change, better, change);
        return (
          <DataRow
            key={point.date}
            cells={[
              toDate?.category === point.date ? (
                <>
                  {calendarDate(point.date, grain)}{" "}
                  <span className="text-ink-muted">{toDate.words}</span>
                </>
              ) : (
                calendarDate(point.date, grain)
              ),
              point.value === null ? (
                formatValue(point.value, format, brand)
              ) : (
                <RowsNumber key="value" target={rowsOf(point.date)}>
                  {formatValue(point.value, format, brand)}
                </RowsNumber>
              ),
              ...(compared
                ? [
                    formatValue(before, format, brand),
                    change !== null
                      ? `${changeText(change, brand)}${said === null || said === "flat" ? "" : ` ${said}`}`
                      : // From 0 to 0 has no percentage and no change.
                        !open && point.value !== null && point.value === before
                        ? "No change"
                        : formatValue(null, format, brand),
                  ]
                : []),
            ]}
          />
        );
      })}
    </DataTable>
  );
}

/** What a note says and where it applies; who wrote it does not draw it. */
type NoteBody = Pick<Annotation, "id" | "date" | "to" | "narrow" | "text">;

/** A note's text with the dimensions it is limited to, such as "Price change (market: AE)". */
export function noteText(
  annotation: NoteBody,
  valueName: NameOf = (value) => value,
): string {
  const narrowed = Object.entries(annotation.narrow).map(
    ([field, value]) =>
      `${field.split(".").at(-1) ?? field}: ${valueName(value, field)}`,
  );
  return narrowed.length === 0
    ? annotation.text
    : `${annotation.text} (${narrowed.join(", ")})`;
}

/**
 * An annotation sits on the last point at or before its date, so a week or month
 * point carries the notes of its days. A range that began before the first point
 * and reaches into the window sits on the first point.
 */
export function markersOn(
  categories: readonly string[],
  annotations: readonly NoteBody[],
  valueName?: NameOf,
  drawn?: { start: string; end: string },
): Marker[] {
  const first = categories[0];
  return annotations.flatMap((annotation) => {
    // A note on days the line leaves out stays in the list: no point is its.
    if (
      drawn !== undefined &&
      (annotation.date > drawn.end ||
        (annotation.to ?? annotation.date) < drawn.start)
    )
      return [];
    const category =
      first !== undefined && annotation.date < first
        ? (annotation.to ?? annotation.date) >= first
          ? first
          : undefined
        : categories.findLast((each) => each <= annotation.date);
    return category === undefined
      ? []
      : [{ category, text: noteText(annotation, valueName) }];
  });
}

const noteDate = (annotation: NoteBody) =>
  annotation.to === null || annotation.to === annotation.date
    ? calendarDate(annotation.date, "day")
    : `${calendarDate(annotation.date, "day")} to ${calendarDate(annotation.to, "day")}`;

/** What the reader may do to the notes of this trend; the sheet that does it is the trend's. */
export type NoteTools = {
  writer: NoteWriter;
  open: (state: NoteSheetState) => void;
};

// A note's actions are words in its row, not boxed buttons; a phone or a finger
// still gets a 44 px target.
const NOTE_ACTION =
  "inline-flex min-h-6 shrink-0 cursor-pointer items-center justify-center gap-1 rounded border-0 bg-transparent px-1 text-meta max-sm:min-h-(--tap) max-sm:min-w-(--tap) pointer-coarse:min-h-(--tap) pointer-coarse:min-w-(--tap)";

/** The notes as a short visible list, so a reader, a screen reader and a page find reach their text. */
export function TrendNotes({
  notes,
  tools,
}: {
  notes: readonly Annotation[];
  /** Only a reader who may run the project's annotation action has these. */
  tools?: NoteTools;
}) {
  const valueName = usePageNameOf();
  if (notes.length === 0 && tools === undefined) return null;
  const first = tools?.writer.actions[0];
  return (
    <section data-trend-notes aria-label="Notes" className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <h4 className="text-meta font-medium text-ink-secondary">Notes</h4>
        {tools?.writer.actions.map((action) => (
          <button
            key={action.name}
            type="button"
            data-add-note
            className={`${NOTE_ACTION} text-accent hover:underline`}
            onClick={() => {
              tools.open({ kind: "add", action });
            }}
          >
            <Plus size={14} aria-hidden="true" />
            {tools.writer.actions.length > 1
              ? `Add note · ${action.label}`
              : "Add note"}
          </button>
        ))}
      </div>
      <ul className="mt-1 flex min-w-0 flex-col gap-1 text-meta text-ink">
        {notes.map((note) => (
          <li
            key={note.id}
            className="flex min-w-0 flex-wrap items-center gap-x-2"
          >
            {/* The text wraps beside its actions rather than pushing them down. */}
            <span className="min-w-0 break-words max-sm:flex-1 max-sm:basis-40">
              <span className="text-ink-secondary">{noteDate(note)}:</span>{" "}
              {noteText(note, valueName)}
              <span className="text-ink-secondary">
                {" · "}
                {note.author_name ?? "Someone"}
              </span>
            </span>
            {tools !== undefined &&
              first !== undefined &&
              note.author === tools.writer.me && (
                <span className="flex gap-1">
                  {(["edit", "hide"] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      className={`${NOTE_ACTION} text-ink-secondary underline decoration-border underline-offset-3 hover:text-ink`}
                      data-note-action={kind}
                      onClick={() => {
                        tools.open({ kind, action: first, note });
                      }}
                    >
                      {kind === "edit" ? "Edit" : "Hide"}
                    </button>
                  ))}
                </span>
              )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function TrendLine({
  metric,
  index,
  props,
  trend: ranges,
  annotate,
  view,
  large,
  tools,
  onFigure,
}: {
  metric: MetricRef;
  /** The metric's place in the block's list, which names its parts in the page read. */
  index: number;
  props: BlockProps;
  trend: TrendRanges;
  annotate: boolean;
  view: TrendView;
  large: ReturnType<typeof useLargeView>;
  tools: ReactNode;
  /** Hears the drawn line's CSV; null while there is nothing to show large. */
  onFigure: (csv: string | null) => void;
}) {
  const valueName = usePageNameOf();
  const { filters, parameter } = props;
  const { data: brand, error: brandError } = useQuery(brandQuery);
  const scope = usePageViewer(true);
  const viewerFailure = usePageViewerFailure();
  const meaning = useMeanings(scope).metric(
    metric.dataset,
    metric.metric,
    readable(metric.metric),
  );
  const descriptor = usePageMetricRead(scope, metric);
  const read = useBlockRead();
  // The page read answers the tab the trend opens on. Another tab reads on
  // its own once the reader opens it, as a table's next page does.
  const planned = trendTabPlanned(props.inputs, index);
  const { grain } = ranges;
  const query = trendData(
    metric,
    props,
    ranges,
    descriptor ?? undefined,
    planned ? partSource(read ?? undefined, partNames.trend(index)) : undefined,
  );
  const trend = useQuery(
    descriptor === null || (planned && read === null)
      ? { ...query, enabled: false }
      : query,
  );
  const viewer = !annotate || scope === "anonymous" ? null : scope;
  const notes = useQuery({
    ...trendNotesQuery(
      metric,
      filters,
      parameter,
      viewer ?? null,
      noteDays(props.inputs, filters, ranges),
    ),
    enabled: viewer != null,
  });
  const visibleNotes = viewer == null ? undefined : notes.data;
  const writer = useNoteWriter(metric, annotate ? (viewer ?? null) : null);
  const [sheet, setSheet] = useState<NoteSheetState | null>(null);
  const noteTools =
    writer === null
      ? undefined
      : {
          writer,
          open: (state: NoteSheetState) => {
            setSheet(state);
          },
        };
  const { start, end } = ranges.range;
  // Whole steps can leave days of the period out: the block then says which it holds.
  const covered = coveredDays(props.inputs, filters, ranges);
  const seriesScope = useMemo<SeriesScope>(
    () => ({ grain, range: { start, end } }),
    [grain, start, end],
  );
  const categories = useMemo(
    () => trend.data?.current.map((point) => point.date) ?? [],
    [trend.data],
  );
  const { period, soFar, through } = filters;
  const toDate = useMemo(
    () =>
      lastToDate(trend.data?.current ?? [], grain, {
        period,
        range: { start, end },
        soFar,
        through,
      }),
    [trend.data, grain, period, start, end, soFar, through],
  );
  const markers = useMemo(
    () =>
      markersOn(
        // A note sits on a step with a value: an empty one has no dot to draw.
        (trend.data?.current ?? []).flatMap(({ date, value }) =>
          value === null ? [] : [date],
        ),
        visibleNotes ?? [],
        valueName,
        { start, end },
      ),
    [trend.data, visibleNotes, valueName, start, end],
  );
  const comparisonLabel = trendComparisonName(
    grain,
    filters.compare,
    trendGrain(props.inputs, filters),
  );
  const lines = useMemo(
    () =>
      trend.data === undefined
        ? []
        : [
            {
              name: trend.data.label,
              values: trend.data.current.map((point) => point.value),
            },
            ...(trend.data.previous.length === 0
              ? []
              : [
                  {
                    name: comparisonLabel,
                    previous: true,
                    values: trend.data.previous.map((point) => point.value),
                  },
                ]),
          ],
    [trend.data, comparisonLabel],
  );
  const drawn =
    trend.error === null &&
    brandError === null &&
    brand !== undefined &&
    (trend.data?.current.length ?? 0) > 0;
  const written = useMemo(
    () =>
      drawn && trend.data ? trendCsv([trend.data], filters.whole?.end) : null,
    [drawn, trend.data, filters.whole?.end],
  );
  useEffect(() => {
    onFigure(written);
  }, [written, onFigure]);
  const open = useRowsOpener();
  const rowsOf = (date: string) =>
    pageTarget(metric, {
      label: trend.data?.label ?? readable(metric.metric),
      filters,
      parameter,
      range: pointDays(date, ranges),
    });
  const shownNotes = visibleNotes ?? [];
  const { data } = trend;
  const better = data?.direction ?? null;
  const figure = (whole: boolean) => {
    if (scope === null && viewerFailure !== null)
      return <BlockFailure error={viewerFailure} />;
    if (descriptor === null) return <Loading what="the trend" />;
    if (trend.error !== null) return <BlockFailure error={trend.error} />;
    if (brandError !== null) return <BlockFailure error={brandError} />;
    if (data === undefined || brand === undefined)
      return <Loading what="the trend" />;
    if (data.current.length === 0)
      return (
        // Another of its metrics may have values.
        <BlockEmpty
          filtered
          nothing={metricRefs(props.inputs.metrics).length === 1}
        />
      );
    return (
      <>
        {covered !== null && (
          <p data-covered-days className="text-meta text-ink-secondary">
            {periodText(covered.start, covered.end, "en-GB", "short")}
          </p>
        )}
        {/* A limited line says so: its label alone could read as the metric. */}
        {metric.where !== undefined && (
          <p
            data-figure-about
            data-mb-sealed=""
            className="text-meta text-ink-secondary"
          >
            <Explained alone meaning={meaning}>
              {data.label}
            </Explained>
            :{" "}
            {data.governed !== undefined &&
              figureAbout(data.governed, metric, valueName)}
          </p>
        )}
        {view === "table" ? (
          <TrendTable
            label={data.label}
            meaning={meaning}
            grain={grain}
            current={data.current}
            previous={data.previous}
            comparisonLabel={comparisonLabel}
            format={data.format}
            brand={brand}
            better={better}
            whole={whole}
            keep={!large.offered}
            toDate={toDate}
            rowsOf={rowsOf}
          />
        ) : (
          <ReportLine
            categories={categories}
            dateGrain={grain}
            lines={lines}
            markers={markers}
            format={data.format}
            brand={brand}
            label={`${data.label} over the period. Numbers are available through the metric's values.${
              shownNotes.length === 0 ? "" : " Its notes are listed below."
            }`}
            comparisonLabel={comparisonLabel}
            better={better}
            scope={whole ? undefined : seriesScope}
            zoom
            dotLonePoints
            toDate={toDate}
            onSelect={
              open === undefined
                ? undefined
                : (date) => {
                    open(rowsOf(date), null);
                  }
            }
          />
        )}
        <TrendNotes notes={shownNotes} tools={noteTools} />
        {viewer != null && notes.error !== null && (
          <p role="status" className="text-meta text-ink-secondary">
            Annotations could not be loaded.
          </p>
        )}
      </>
    );
  };
  return (
    <>
      <LargeBlock
        large={large}
        title={data?.label ?? readable(metric.metric)}
        tools={tools}
      >
        {figure}
      </LargeBlock>
      {sheet !== null && writer !== null && (
        <NoteSheet
          // A sheet belongs to the notes it was opened on.
          key={`${sheet.kind}:${"note" in sheet ? sheet.note.id : sheet.action.name}`}
          state={sheet}
          writer={writer}
          metric={metric}
          label={data?.label ?? readable(metric.metric)}
          range={noteDays(props.inputs, filters, ranges)}
          filters={filters}
          parameter={parameter}
          close={() => {
            setSheet(null);
          }}
        />
      )}
    </>
  );
}

function ViewSwitch({
  view,
  choose,
}: {
  view: TrendView;
  choose: (view: TrendView) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Show as"
      data-trend-view
      className="mb-segmented"
    >
      {(
        [
          ["chart", "Chart", ChartLine],
          ["table", "Table", Table],
        ] as const
      ).map(([value, name, Icon]) => (
        <button
          key={value}
          type="button"
          aria-pressed={view === value}
          aria-label={name}
          title={name}
          // An icon choice is square at a phone's 44 px target.
          className="max-sm:min-w-(--tap) pointer-coarse:min-w-(--tap)"
          onClick={() => {
            choose(value);
          }}
        >
          <Icon size={15} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

const STEPS = {
  day: "Day",
  week: "Week",
  month: "Month",
  quarter: "Quarter",
  year: "Year",
} satisfies Record<TrendGrain, string>;

/** The steps the trend may be drawn in; with one alone there is nothing to choose. */
function StepSwitch({
  steps,
  step,
  choose,
}: {
  steps: readonly TrendGrain[];
  step: TrendGrain;
  choose: (step: TrendGrain) => void;
}) {
  if (steps.length < 2) return null;
  return (
    <Select
      aria-label="Show by"
      title="How much time each point of this chart covers"
      value={step}
      onChange={(event) => {
        const next = steps.find((each) => each === event.target.value);
        if (next !== undefined) choose(next);
      }}
    >
      {steps.map((each) => (
        <option key={each} value={each}>
          {STEPS[each]}
        </option>
      ))}
    </Select>
  );
}

/** How many metrics show as buttons; a longer list is a menu. */
const CHOICES = 6;

/** The trend's metrics as one row of buttons, or as a menu where that row has no room. */
function MetricChoice({
  choices,
  chosen,
  choose,
}: {
  choices: readonly {
    id: string;
    name: string;
    about: string;
    meaning: Meaning | undefined;
    /** What the figure is limited to. */
    note?: string;
  }[];
  chosen: number;
  choose: (index: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const buttons = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(choices.length > CHOICES);
  useLayoutEffect(() => {
    const held = box.current;
    // The row's own width, read once while it is drawn: the menu that takes
    // its place has another.
    const needed = buttons.current?.scrollWidth;
    if (held === null || needed === undefined) return;
    const fit = () => {
      setMenu(needed > held.clientWidth);
    };
    fit();
    if (!("ResizeObserver" in window)) return;
    const observer = new ResizeObserver(fit);
    observer.observe(held);
    return () => {
      observer.disconnect();
    };
  }, []);
  return (
    <div ref={box} data-tools className="flex min-w-0">
      {menu ? (
        <MetricSelect
          label="Metric"
          meaning={choices[chosen]?.meaning}
          labelClass="flex min-w-0 max-w-full items-center gap-2 text-meta text-ink-secondary"
          className="min-w-0 max-w-full"
          value={chosen}
          onChange={(event) => {
            choose(Number(event.target.value));
          }}
        >
          {choices.map(({ id, name }, index) => (
            <option key={id} value={index}>
              {name}
            </option>
          ))}
        </MetricSelect>
      ) : (
        <div
          ref={buttons}
          role="tablist"
          aria-label="Metric"
          className="mb-segmented max-w-full flex-nowrap"
        >
          {choices.map(({ id, name, about, meaning, note }, index) => (
            <button
              key={id}
              type="button"
              role="tab"
              title={meaning === undefined ? about : undefined}
              aria-selected={index === chosen}
              onClick={() => {
                choose(index);
              }}
            >
              <Explained meaning={meaning} note={note}>
                {name}
              </Explained>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** One line per metric over the period, the comparison period as a quieter second line, and the annotations on it as markers. */
export default function Trend(given: BlockProps) {
  const step = useTrendStep(given.inputs, given.place);
  const props = { ...given, inputs: step.inputs };
  const metrics = metricRefs(props.inputs.metrics);
  const figures = metrics.map(figureId);
  const [chosen, setChosen] = useBlockView("trend", "metric");
  const large = useLargeView();
  const [figure, setFigure] = useState<string | null>(null);
  const drawn = figure !== null;
  const offersCsv = useCsvOffered(given.inputs);
  const search = useLocation({ select: (location) => location.search });
  const navigate = useNavigate({ from: "/pages/$" });
  const viewKey = trendViewKey(props.place);
  const pictured = usePicturedViews("trend");
  const view: TrendView =
    (pictured === undefined ? search[viewKey] : pictured.view) === "table"
      ? "table"
      : "chart";
  useBlockViews("trend", { view: view === "table" ? view : undefined });
  const setView = (next: TrendView) => {
    void navigate({
      search: (previous) =>
        pagesSearch({
          ...previous,
          [viewKey]: next === "table" ? "table" : undefined,
        }),
      resetScroll: false,
    });
  };
  const viewer = usePageViewer(true);
  const descriptors = usePageMetricDescriptors(viewer);
  const meanings = useMeanings(viewer);
  // The governed name; a restricted metric has no descriptor to read it from.
  const governedName = (ref: MetricRef) =>
    descriptors?.[`${ref.dataset}.${ref.metric}`]?.label ??
    readable(ref.metric);
  const valueName = usePageNameOf();
  const nameOf = (ref: MetricRef) => ref.heading ?? governedName(ref);
  const index = Math.max(
    0,
    figures.findIndex((figure) => figure === chosen),
  );
  const metric = metrics[index];
  const { inputs } = props;
  const ranges = trendRanges(inputs, props.filters);
  const own = trendGrain(inputs, props.filters);
  const stepRead = useChosenRead(
    step.at,
    // Another tab reads on its own, at any step.
    trendTabPlanned(inputs, index) ? ranges.grain : own,
    (asked) =>
      trendTabPlanned(inputs, index)
        ? trendRanges(withTrendGrain(given.inputs, asked), props.filters).grain
        : own,
  );
  if (metric === undefined)
    return <BlockEmpty>This block names no metric.</BlockEmpty>;
  const { choose } = step;
  const tools = (
    <div className="flex shrink-0 items-center gap-2">
      <BlockReach />
      {choose !== undefined && (
        <StepSwitch
          steps={trendSteps(inputs, props.filters)}
          step={ranges.grain}
          choose={(next) => {
            choose(next === own ? undefined : next);
          }}
        />
      )}
      <ViewSwitch view={view} choose={setView} />
      {figure !== null && (
        <DownloadText
          name={`${nameOf(metric)}.csv`}
          text={offersCsv ? () => figure : undefined}
        />
      )}
    </div>
  );
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div data-tools className="flex items-center gap-2 self-end">
        {tools}
        <BlockToolsHint />
        <LargeViewButton large={large} disabled={!drawn} />
      </div>
      {metrics.length > 1 && (
        <MetricChoice
          // Other names take other room.
          key={metrics.map(nameOf).join("\n")}
          chosen={index}
          choose={(next) => {
            setChosen(figures[next]);
          }}
          choices={metrics.map((each) => ({
            id: `${each.dataset}.${figureAql(each)}`,
            name: nameOf(each),
            about:
              each.heading === undefined
                ? each.metric
                : figureAbout(governedName(each), each, valueName),
            meaning: meanings.metric(
              each.dataset,
              each.metric,
              governedName(each),
            ),
            note:
              each.where === undefined
                ? undefined
                : figureAbout(governedName(each), each, valueName),
          }))}
        />
      )}
      {metrics.length > 1 && <PictureChoice>{nameOf(metric)}</PictureChoice>}
      <ChosenRead {...stepRead}>
        <TrendLine
          key={`${metric.dataset}.${figureAql(metric)}`}
          metric={metric}
          index={index}
          props={props}
          trend={ranges}
          annotate={trendAnnotations(metric, inputs)}
          view={view}
          large={large}
          tools={tools}
          onFigure={setFigure}
        />
      </ChosenRead>
    </div>
  );
}
