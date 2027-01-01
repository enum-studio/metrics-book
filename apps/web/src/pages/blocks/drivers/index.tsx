import { formatValue, type NumberBrand } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { CatalogMetricName } from "../../../catalog/metric/metric-name";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import { brandQuery } from "../../../shell/brand";
import { pointsText, shownName } from "../../../shell/text";
import { driversQuery } from "../guide/queries";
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

type Drivers = NonNullable<ReturnType<typeof useDrivers>["data"]>;
type Term = Extract<Drivers["terms"][number], { visible: true }>;

function useDrivers(
  ref: { dataset: string; metric: string },
  filters: BlockProps["filters"],
) {
  return useQuery(driversQuery(ref, guideRangesOf(filters, ref)));
}

const capitalise = (text: string) =>
  text.replace(/^\p{Ll}/u, (initial) => initial.toUpperCase());

function TermRow({ term, brand }: { term: Term; brand: NumberBrand }) {
  const format = useMetricFormat(term);
  const show = (value: string | null) =>
    value === null
      ? "No value"
      : formatValue(value, format.data ?? null, brand);
  return (
    <li
      data-driver-term
      className="grid grid-cols-1 gap-1 py-3 md:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_auto] md:items-baseline md:gap-3"
    >
      <MetricLink
        dataset={term.dataset}
        metric={term.metric}
        className="link min-w-0 break-words"
      >
        <CatalogMetricName dataset={term.dataset} metric={term.metric}>
          {shownName(term, term.metric)}
        </CatalogMetricName>
      </MetricLink>
      <span className="tabular-nums text-ink-secondary">
        {show(term.current)} against {show(term.prior)}
      </span>
      {term.points !== null && (
        <span data-driver-points className="tabular-nums">
          {pointsText(term.points, brand)}
        </span>
      )}
    </li>
  );
}

function Answer({
  data,
  brand,
  also,
}: {
  data: Drivers;
  brand: NumberBrand;
  also: readonly string[];
}) {
  const label = shownName(data, data.metric);
  const collapsed = data.terms.some((term) => !term.visible);
  useCsvLines(
    ["metric", "value", "comparison", "points", "direction", "reason"],
    [
      // A hidden term hides the others, as on screen.
      ...(collapsed
        ? [[label, NOT_VISIBLE]]
        : data.terms.flatMap((term) =>
            term.visible
              ? [
                  [
                    shownName(term, term.metric),
                    term.current,
                    term.prior,
                    term.points,
                  ],
                ]
              : [],
          )),
      ...data.influences.flatMap((influence) =>
        influence.visible
          ? [
              [
                shownName(influence, influence.metric),
                null,
                null,
                null,
                influence.direction,
                influence.reason,
              ],
            ]
          : [],
      ),
    ],
  );
  return (
    <section data-drivers className="panel min-w-0 space-y-4 bg-surface">
      <h3 className="text-section font-semibold text-ink">Why {label} moved</h3>
      {data.sentence !== null && <p data-drivers-sentence>{data.sentence}</p>}
      {collapsed ? (
        // A visible term beside a hidden one would give the hidden one away
        // by subtraction, so the parent stands alone.
        <ul
          data-driver-terms
          data-hidden-terms
          className="divide-y divide-border"
        >
          <li data-hidden className="grid gap-1 py-3">
            <MetricLink
              dataset={data.dataset}
              metric={data.metric}
              className="link min-w-0 break-words"
            >
              <CatalogMetricName dataset={data.dataset} metric={data.metric}>
                {label}
              </CatalogMetricName>
            </MetricLink>
            <NotVisible />
          </li>
        </ul>
      ) : (
        data.terms.length > 0 && (
          <ul data-driver-terms className="divide-y divide-border">
            {data.terms.map((term) =>
              term.visible ? (
                <TermRow
                  key={`${term.dataset}.${term.metric}`}
                  term={term}
                  brand={brand}
                />
              ) : null,
            )}
          </ul>
        )
      )}
      {data.influences.length > 0 && (
        <div data-drivers-influences>
          <h4 className="text-meta text-ink-secondary mb-2">What moves it</h4>
          <ul className="divide-y divide-border">
            {data.influences.map((influence, index) =>
              influence.visible ? (
                <li
                  key={`${influence.dataset}.${influence.metric}`}
                  data-influence
                  className="grid grid-cols-1 gap-1 py-3 md:grid-cols-2 md:gap-3"
                >
                  <MetricLink
                    dataset={influence.dataset}
                    metric={influence.metric}
                    className="link min-w-0 break-words"
                  >
                    <CatalogMetricName
                      dataset={influence.dataset}
                      metric={influence.metric}
                    >
                      {shownName(influence, influence.metric)}
                    </CatalogMetricName>
                  </MetricLink>
                  <div>
                    {influence.direction !== null && (
                      <span className="text-meta text-ink-secondary">
                        {capitalise(influence.direction)}
                      </span>
                    )}
                    {influence.reason !== null && (
                      <p>{capitalise(influence.reason)}</p>
                    )}
                  </div>
                </li>
              ) : (
                <li
                  key={`hidden-${String(index)}`}
                  data-hidden
                  className="py-3"
                >
                  <NotVisible />
                </li>
              ),
            )}
          </ul>
        </div>
      )}
      <PeriodCaption {...answerRanges(data.period)} also={also} />
    </section>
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
  const drivers = useDrivers(reference, filters);
  const brand = useQuery(brandQuery);
  if (isHidden(drivers.error)) return <NotVisible />;
  if (drivers.error !== null) return <BlockFailure error={drivers.error} />;
  if (drivers.data === undefined || brand.data === undefined)
    return <BlockSkeleton what="what moved it" shape="bars" />;
  if (drivers.data.terms.length === 0 && drivers.data.influences.length === 0)
    return <BlockEmpty>This metric has no product to explain.</BlockEmpty>;
  return <Answer data={drivers.data} brand={brand.data} also={also} />;
}

export default function DriversBlock({
  inputs,
  filters,
  parameter,
}: BlockProps) {
  const reference = metricRef(inputs.metric);
  return reference === undefined ? (
    <BlockEmpty>This block names no metric.</BlockEmpty>
  ) : (
    <Loaded
      reference={reference}
      filters={filters}
      also={wholeWords(filters, parameter)}
    />
  );
}
