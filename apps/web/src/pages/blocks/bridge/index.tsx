import { formatValue, type NumberBrand } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { CatalogMetricName } from "../../../catalog/metric/metric-name";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import { brandQuery } from "../../../shell/brand";
import { shownName } from "../../../shell/text";
import { bridgeQuery } from "../guide/queries";
import {
  answerRanges,
  isHidden,
  NOT_VISIBLE,
  NotVisible,
  PeriodCaption,
  guideRangesOf,
  useMetricFormat,
  wholeWords,
} from "../guide/value";
import { useCsvLines } from "../block-csv";
import { BlockEmpty, BlockFailure } from "../state";
import { metricRef, type BlockProps } from "../types";
import { BlockSkeleton } from "../skeleton";

type Bridge = NonNullable<ReturnType<typeof useBridge>["data"]>;
type Line = Extract<Bridge["lines"][number], { visible: true }>;

function useBridge(
  ref: { dataset: string; metric: string },
  filters: BlockProps["filters"],
) {
  return useQuery(bridgeQuery(ref, guideRangesOf(filters, ref)));
}

/** Where each bar sits on a 0 to 100 track: from the running total, or from zero for the start and a subtotal. */
export function barsOf(lines: Bridge["lines"]) {
  let run: number | null = 0;
  const spans = lines.map((line) => {
    if (!line.visible) {
      // A hidden step leaves the running total unknown until the next subtotal.
      run = null;
      return null;
    }
    const amount = Math.abs(Number(line.value ?? 0));
    if (line.kind !== "step") {
      run = Number(line.value ?? 0);
      return { from: 0, to: run };
    }
    if (run === null) return null;
    const from: number = run;
    run = from + (line.sign === -1 ? -amount : amount);
    return { from, to: run };
  });
  const top = Math.max(
    ...spans.flatMap((span) => (span === null ? [] : [span.from, span.to])),
    0,
  );
  return spans.map((span) =>
    span === null || top <= 0
      ? null
      : {
          x: (Math.min(span.from, span.to) / top) * 100,
          width: Math.max((Math.abs(span.to - span.from) / top) * 100, 0.6),
        },
  );
}

const colour = (line: Line) =>
  line.kind === "step"
    ? line.sign === -1
      ? "fill-worse"
      : "fill-better"
    : line.kind === "start"
      ? "fill-ink-secondary"
      : "fill-accent";

function Amount({ line, brand }: { line: Line; brand: NumberBrand }) {
  const format = useMetricFormat(line);
  return (
    <span
      data-bridge-value
      className="col-start-2 row-start-1 text-end tabular-nums look-numbers lg:col-start-3"
    >
      {line.value === null
        ? "No value"
        : formatValue(line.value, format.data ?? null, brand)}
    </span>
  );
}

function Row({
  line,
  bar,
  brand,
}: {
  line: Bridge["lines"][number];
  bar: { x: number; width: number } | null;
  brand: NumberBrand;
}) {
  if (!line.visible)
    return (
      <li data-bridge-row data-hidden className="py-2 lg:col-span-4">
        <NotVisible />
      </li>
    );
  const strong = line.kind !== "step";
  return (
    <li
      data-bridge-row
      data-kind={line.kind}
      className={`grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 py-2 lg:col-span-4 lg:grid-cols-subgrid ${strong ? "font-semibold" : ""}`}
    >
      <MetricLink
        dataset={line.dataset}
        metric={line.metric}
        className="link col-start-1 row-start-1 min-w-0 break-words"
      >
        {line.kind === "step" && (
          <span
            data-bridge-sign
            aria-label={line.sign === -1 ? "minus" : "plus"}
          >
            {line.sign === -1 ? "−" : "+"}{" "}
          </span>
        )}
        <CatalogMetricName dataset={line.dataset} metric={line.metric}>
          {shownName(line, line.metric)}
        </CatalogMetricName>
      </MetricLink>
      <svg
        data-bridge-bar
        viewBox="0 0 100 10"
        preserveAspectRatio="none"
        aria-hidden="true"
        className="col-span-3 row-start-2 h-3 w-full lg:col-span-1 lg:col-start-2 lg:row-start-1"
      >
        {bar !== null && (
          <rect
            x={bar.x}
            y="1"
            width={bar.width}
            height="8"
            rx="0.6"
            className={colour(line)}
          />
        )}
      </svg>
      <Amount line={line} brand={brand} />
      <span
        data-bridge-share
        className="col-start-3 row-start-1 min-w-12 text-end tabular-nums text-ink-secondary lg:col-start-4"
      >
        {line.share === null ? "" : formatValue(line.share, "0%", brand)}
      </span>
    </li>
  );
}

function Waterfall({
  data,
  brand,
  also,
}: {
  data: Bridge;
  brand: NumberBrand;
  also: readonly string[];
}) {
  const start = data.lines.find(
    (line): line is Line => line.visible && line.kind === "start",
  );
  const bars = barsOf(data.lines);
  const { truncated } = data;
  useCsvLines(
    ["metric", "sign", "value", "share"],
    data.lines.map((line) =>
      line.visible
        ? [
            shownName(line, line.metric),
            line.kind !== "step" ? "" : line.sign === -1 ? "minus" : "plus",
            line.value,
            line.share,
          ]
        : [NOT_VISIBLE],
    ),
  );
  return (
    <figure data-bridge className="panel min-w-0 bg-surface">
      <figcaption className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-section font-semibold text-ink">
          {`From ${start === undefined ? shownName(data, data.metric) : shownName(start, start.metric)} down to ${shownName(data, data.metric)}`}
        </h3>
        {start !== undefined && (
          <span className="text-meta text-ink-muted">
            Share of {shownName(start, start.metric)}
          </span>
        )}
      </figcaption>
      {/* The rows share the list's columns, so every bar is drawn on one scale. */}
      <ol className="divide-y divide-border lg:grid lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto_auto] lg:gap-x-3">
        {data.lines.map((line, index) => (
          <Row
            key={
              line.visible
                ? `${line.dataset}.${line.metric}`
                : `hidden-${String(index)}`
            }
            line={line}
            bar={bars[index] ?? null}
            brand={brand}
          />
        ))}
      </ol>
      <div className="mt-3">
        <PeriodCaption {...answerRanges(data.period)} also={also} />
      </div>
      {truncated && (
        <p data-bridge-truncated className="mt-3 text-meta text-ink-muted">
          The bridge is cut short here. Open a metric above for the rest.
        </p>
      )}
    </figure>
  );
}

export default function BridgeBlock({
  inputs,
  filters,
  parameter,
}: BlockProps) {
  const reference = metricRef(inputs.metric);
  if (reference === undefined)
    return <BlockEmpty>This block names no metric.</BlockEmpty>;
  return (
    <Loaded
      reference={reference}
      filters={filters}
      also={wholeWords(filters, parameter)}
    />
  );
}

function Loaded({
  reference,
  filters,
  also,
}: {
  reference: { dataset: string; metric: string };
  filters: BlockProps["filters"];
  also: readonly string[];
}) {
  const bridge = useBridge(reference, filters);
  const brand = useQuery(brandQuery);
  if (isHidden(bridge.error)) return <NotVisible />;
  if (bridge.error !== null) return <BlockFailure error={bridge.error} />;
  if (bridge.data === undefined || brand.data === undefined)
    return <BlockSkeleton what="the bridge" shape="bridge" />;
  if (bridge.data.lines.length === 0)
    return <BlockEmpty>This metric has no sum to bridge.</BlockEmpty>;
  return <Waterfall data={bridge.data} brand={brand.data} also={also} />;
}
