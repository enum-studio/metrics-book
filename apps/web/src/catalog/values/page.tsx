import { brandQuery } from "../../shell/brand";
import { type NumberBrand, formatValue } from "@metrics-book/charts";
import { pointDays } from "@metrics-book/charts/page-filters";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { Download, X } from "lucide-react";
import { ApiError } from "../../api/client";
import { CopyValue, Select } from "../../shell/page";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { readable, sentence } from "../../shell/text";
import type { Range } from "../../pages/filters";
import { MetricSelect } from "../../pages/blocks/metric-select";
import { breakdownMeaning } from "../breakdown-meaning";
import { RowsNumber } from "../../rows/number";
import { groupFilter, useRowsOpener, type RowsTarget } from "../../rows/open";
import { treeQuery } from "../../api/catalog";
import type { ValuesState } from "../../url-state";
import { MetricHeader } from "../metric/header";
import { metricQuery } from "../metric/queries";
import { Breakdown, comparisonLabel, percent, periodLabel } from "./breakdown";
import {
  GRAINS,
  queryCommand,
  resolveView,
  valuesQuery,
  type Metric,
  type Values,
} from "./queries";
import { ValuesChart } from "./chart";
import { useNameOf } from "../../pages/value-names";
import "./values.css";

/** What a values answer calls the rows without a member. */
const BLANK_MEMBER = "(blank)";

const route = getRouteApi(
  "/shell/tree/catalog/metrics/$dataset/$metric/values",
);
export function Headline({
  headline,
  brand,
  format,
  compare = "last_year",
  rows = null,
}: {
  headline: Values["headline"];
  brand: NumberBrand;
  format: string | null;
  compare?: Values["compare"];
  /** The number as one that opens its rows. */
  rows?: RowsTarget | null;
}) {
  const { change, verdict } = headline;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <strong
        data-headline-value
        className="look-numbers text-[2rem] leading-none font-semibold tracking-tight tabular-nums sm:text-[2.5rem]"
      >
        <RowsNumber target={headline.value === null ? null : rows}>
          {formatValue(headline.value, format, brand)}
        </RowsNumber>
      </strong>
      {compare !== "none" && (
        <span
          className={`inline-flex items-center rounded-full px-2 text-meta leading-6 font-medium tabular-nums ${
            verdict === "worse"
              ? "bg-worse-soft text-worse"
              : verdict === "better"
                ? "bg-better-soft text-better"
                : "bg-sunken text-ink"
          }`}
        >
          {change !== null && verdict !== "flat"
            ? `${change > 0 ? "↑" : "↓"} `
            : ""}
          {verdict === "flat" && change !== null
            ? formatValue(change, "0.0%", brand)
            : headline.value === null && headline.comparison !== null
              ? "No current value"
              : change === null
                ? "No comparison value"
                : percent(change, brand)}
          {verdict ? ` ${verdict}` : ""}
        </span>
      )}
      {compare !== "none" &&
        headline.value === null &&
        headline.comparison !== null && (
          <span>{`${comparisonLabel(compare)}: ${formatValue(headline.comparison, format, brand)}`}</span>
        )}
    </div>
  );
}
export function ValuesFailure({
  error,
  dataset,
}: {
  error: unknown;
  dataset: string;
}) {
  if (error instanceof ApiError && error.kind === "values_unavailable")
    return (
      <EmptyState title="No values available yet">
        <p>{error.message}</p>
        <p>
          Add <code>datasets.{dataset}.date</code> to{" "}
          <code>semantic/metric_values.yml</code>, naming the dataset's date
          field.
        </p>
      </EmptyState>
    );
  if (error instanceof ApiError && [403, 404].includes(error.status))
    return <EmptyState title="Metric not found">{error.message}</EmptyState>;
  return <ErrorState error={error} />;
}
export function MetricFailure({ error }: { error: unknown }) {
  if (error instanceof ApiError && [403, 404].includes(error.status))
    return (
      <>
        <h1 className="page-title">Metric not found</h1>
        <p className="page-note">{error.message}</p>
        <a href="/catalog" className="mb-button mt-4">
          Go to the catalog
        </a>
      </>
    );
  return <ErrorState error={error} />;
}
function View({ metric }: { metric: Metric }) {
  const { data: brand } = useSuspenseQuery(brandQuery);
  const client = useQueryClient();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const params = route.useParams();
  const open = useRowsOpener();
  const nameOf = useNameOf();
  const dataset = metric.dataset ?? params.dataset;
  const name = `${dataset}.${metric.name}`;
  const block = metric.values;
  const view = block ? resolveView(block, search) : undefined;
  const all = useQuery(valuesQuery(name, view ?? {}));
  const member = all.data?.breakdown?.rows.find(
    (row) => row.member === search.member,
  )?.member;
  const selected = useQuery({
    ...valuesQuery(name, { ...view, member }),
    enabled: member !== undefined,
  });
  const change = (patch: Partial<ValuesState>) => {
    void navigate({ search: { ...search, ...patch }, resetScroll: false });
  };
  const answer = member === undefined ? all : selected;
  const controls =
    block && view ? (
      <div className="inline-fields">
        <label>
          Date range
          <Select
            aria-label="Date range"
            value={view.period}
            onChange={(event) => {
              change({ period: event.target.value });
            }}
          >
            {block.periods.map((period) => (
              <option key={period} value={period}>
                {periodLabel(period)}
              </option>
            ))}
          </Select>
        </label>
        <label>
          Group by
          <Select
            aria-label="Group by"
            value={view.grain}
            onChange={(event) => {
              change({ grain: event.target.value });
            }}
          >
            {GRAINS.map((grain) => (
              <option key={grain} value={grain}>
                {sentence(grain)}
              </option>
            ))}
          </Select>
        </label>
        <MetricSelect
          label="Break down by"
          labelClass="labelled-select"
          meaning={breakdownMeaning(
            metric,
            view.breakdown,
            sentence(view.breakdown),
          )}
          value={view.breakdown}
          onChange={(event) => {
            change({ breakdown: event.target.value, member: undefined });
          }}
        >
          {["none", ...Object.keys(block.breakdowns)].map((key) => (
            <option key={key} value={key}>
              {sentence(key)}
            </option>
          ))}
        </MetricSelect>
        {view.breakdown !== "none" && (
          <label>
            <input
              type="checkbox"
              checked={search.lines === true}
              onChange={(event) => {
                change({ lines: event.target.checked });
              }}
            />
            One line per {view.breakdown.replaceAll("_", " ")}
          </label>
        )}
        <label>
          <input
            type="checkbox"
            checked={view.compare !== "none"}
            onChange={(event) => {
              change({ compare: event.target.checked });
            }}
          />
          Compare to{" "}
          {comparisonLabel(
            view.compare === "none" ? block.compare : view.compare,
          ).toLowerCase()}
        </label>
      </div>
    ) : null;
  const error = all.error ?? answer.error;
  const limited = error instanceof ApiError && error.status === 429;
  const data =
    answer.data ??
    (limited
      ? client
          .getQueriesData<Values>({ queryKey: ["catalog", "values", name] })
          .sort(
            ([a], [b]) =>
              (client.getQueryState(a)?.dataUpdatedAt ?? 0) -
              (client.getQueryState(b)?.dataUpdatedAt ?? 0),
          )
          .at(-1)?.[1]
      : undefined);
  if (error && (!limited || data === undefined))
    return (
      <div className="values mt-4 space-y-5">
        {controls}
        <ValuesFailure dataset={dataset} error={all.error ?? answer.error} />
      </div>
    );
  if (data === undefined)
    return (
      <div className="values mt-4 space-y-5">
        {controls}
        <Loading what="metric values" />
      </div>
    );
  const table = all.data ?? data;
  const command = queryCommand(dataset, data.aql);
  const memberField = block?.breakdowns[data.breakdown?.field ?? ""] ?? "";
  const memberName = (stored: string) => nameOf(stored, memberField);
  /**
   * The metric over some days of the answer shown, for one member or all of
   * them. While another breakdown is read, the members are still this one's.
   */
  const rowsOf = (
    picked: string | undefined,
    range: Range = { start: data.from, end: data.to },
  ): RowsTarget | null => {
    const field = block?.breakdowns[data.breakdown?.field ?? ""];
    const group =
      picked === undefined || field === undefined
        ? null
        : groupFilter(field, picked === BLANK_MEMBER ? null : picked);
    if (picked !== undefined && group === null) return null;
    return {
      dataset,
      metric: metric.name,
      label: metric.label ?? readable(metric.name),
      range,
      filters: group === null ? [] : [group],
    };
  };
  const hasValues = data.series.some((series) =>
    series.points.some((point) => point.value !== null),
  );
  const through = data.through !== null && (
    <p className="text-meta text-ink-muted">
      Through{" "}
      {new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }).format(new Date(data.through))}
    </p>
  );
  return (
    <div className="values mt-4 space-y-5">
      {controls}
      {limited && (
        <p role="status" className="text-ui text-ink-muted">
          Too many requests. You are seeing the last result.{" "}
          {error.retryAfter === undefined
            ? "Try again shortly."
            : `Try again in ${String(error.retryAfter)} s.`}
        </p>
      )}
      {member !== undefined && (
        <button
          type="button"
          className="mb-button"
          aria-label={`Clear ${memberName(member)}`}
          onClick={() => {
            change({ member: undefined });
          }}
        >
          {memberName(member)}
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      )}

      {hasValues ? (
        <>
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex flex-col gap-2">
              <Headline
                brand={brand}
                headline={data.headline}
                format={metric.format}
                compare={data.compare}
                rows={rowsOf(member)}
              />
              {through}
            </div>
            <a className="mb-button" href={data.csv_url} download="values.csv">
              <Download size={15} strokeWidth={1.75} aria-hidden="true" />
              Download CSV
            </a>
          </div>
          <ValuesChart
            brand={brand}
            answer={data}
            memberName={memberName}
            lines={
              search.lines === true &&
              view?.breakdown !== "none" &&
              data.breakdown !== null &&
              member === undefined
            }
            onSelect={
              open === undefined
                ? undefined
                : (start) => {
                    const target = rowsOf(
                      member,
                      pointDays(start, {
                        grain: data.grain,
                        range: { start: data.from, end: data.to },
                      }),
                    );
                    if (target !== null) open(target, null);
                  }
            }
          />
        </>
      ) : (
        <>
          {through}
          <EmptyState title="No values in this date range">
            Choose another date range.
          </EmptyState>
        </>
      )}
      {table.breakdown && (
        <Breakdown
          brand={brand}
          breakdown={table.breakdown}
          meaning={breakdownMeaning(
            metric,
            table.breakdown.field,
            sentence(table.breakdown.field),
          )}
          headline={table.headline}
          compare={data.compare}
          format={metric.format}
          share={metric.tags.includes("rollup:sum")}
          member={member}
          select={(member) => {
            change({ member });
          }}
          memberName={memberName}
          rowsOf={(picked) => rowsOf(picked)}
        />
      )}
      {/* A member the query cannot hold safely: no command to paste. */}
      {data.aql_exact && (
        <details>
          <summary className="mb-2 text-ink-secondary">Show the query</summary>
          <CopyValue
            label="Query"
            name="Copy query"
            value={command}
            showLabel={false}
          />
        </details>
      )}
    </div>
  );
}
export default function MetricValues() {
  const { dataset, metric } = route.useParams();
  const search = route.useSearch();
  const result = useQuery(metricQuery(dataset, metric));
  const catalog = useQuery(treeQuery);
  if (result.isPending) return <Loading what="the metric" />;
  if (result.isError) return <MetricFailure error={result.error} />;
  return (
    <div>
      <MetricHeader
        metric={result.data}
        dataset={dataset}
        datasetLabel={
          catalog.data?.datasets.find((entry) => entry.name === dataset)?.label
        }
        active="values"
        search={search}
      />
      <View metric={result.data} />
    </div>
  );
}
