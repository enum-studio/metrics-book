import { KindLink } from "../../shell/ui";
import {
  changeRoundsToZero,
  formatDifference,
  formatStatus,
  formatValue,
} from "@metrics-book/charts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowRight, Check, Copy } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { treeQuery } from "../../api/catalog";
import { changeArrow, verdict } from "../../charts/change";
import { Formula, arithmetic } from "../../catalog/formula/formula";
import { ReportMarkdown } from "./deferred";
import {
  metricParams,
  qualifiedMetricName,
} from "../../catalog/metric/identity";
import { OwnerFact, useUnlisted } from "../../catalog/metric/owner-fact";
import { TreeFormula } from "../../catalog/metric/tree-formula";
import {
  linked,
  metricName,
  metricQuery,
  nameFrom,
  operands,
  shortly,
} from "../../catalog/metric/queries";
import { SheetSections } from "../../catalog/metric/sections";
import {
  MetricSheetContext,
  type SheetMetric,
} from "../../catalog/metric/sheet-link";
import { ApiError } from "../../api/client";
import { brandQuery } from "../../shell/brand";
import { SideSheet } from "../../shell/side-sheet";
import { ErrorState } from "../../shell/states";
import {
  HEADLINE_STATUS,
  StatusChip,
  showsFigure,
  StatusChangeLine,
  statusChange,
} from "../../shell/status-chip";
import { sentence } from "../../shell/text";
import { RowsNumber } from "../../rows/number";
import { pageTarget } from "../../rows/open";
import { changeUntil } from "../ends-apart";
import { changeBase, type PageFilters } from "../filters";
import { tileQuery } from "./data";
import {
  figureFilters,
  PeriodCaption,
  isHidden,
  NOT_VISIBLE,
  NotVisible,
} from "./guide/value";
import { BlockFailure } from "./state";
import type { Parameter } from "./types";
import { BlockSkeleton } from "./skeleton";

/** The sheet's address: `<dataset>.<metric>`, as a metric's qualified name. */
export const sheetKey = ({ dataset, metric }: SheetMetric) =>
  `${dataset}.${metric}`;

/** The metric a `?metric=` value names, or undefined when it names none. */
export function sheetMetric(key: string | undefined): SheetMetric | undefined {
  if (key === undefined || !key.includes(".")) return undefined;
  const { dataset, metric } = metricParams(key);
  return dataset === "" || metric === "" ? undefined : { dataset, metric };
}

const tag = (tags: readonly string[], family: string) =>
  tags
    .find((entry) => entry.startsWith(`${family}:`))
    ?.slice(family.length + 1);

/**
 * The sheet's place in the address: `?metric=` and nothing else of the search
 * changes. Opening pushes an entry; swapping to another metric and closing
 * replace the current one, so Back leaves the page without reopening the sheet.
 */
export function useMetricSheetSearch() {
  const search = useSearch({ strict: false });
  const navigate = useNavigate();
  const current = typeof search.metric === "string" ? search.metric : undefined;
  const change = useCallback(
    (key: string | undefined) => {
      void navigate({
        to: ".",
        search: (previous: Record<string, string | string[] | undefined>) => {
          const next = { ...previous };
          if (key === undefined) delete next.metric;
          else next.metric = key;
          return next;
        },
        replace: current !== undefined,
        resetScroll: false,
      });
    },
    [navigate, current],
  );
  return { current, change };
}

/**
 * Gives every metric link under it the sheet, and draws the sheet while the
 * address names a metric. Focus returns to the link that opened it.
 */
export function MetricSheetHost({
  current,
  change,
  filters,
  filtered,
  parameter,
  children,
}: {
  current: string | undefined;
  change: (key: string | undefined) => void;
  filters: PageFilters;
  /** The page has a filter bar; without one a figure reads the guide's period. */
  filtered: boolean;
  parameter: Parameter;
  children: ReactNode;
}) {
  const opener = useRef<HTMLElement | null>(null);
  const open = useCallback(
    (metric: SheetMetric, from: HTMLElement) => {
      // A link inside the sheet swaps the metric; the page's own link stays the way back.
      if (current === undefined) opener.current = from;
      change(sheetKey(metric));
    },
    [current, change],
  );
  const reference = sheetMetric(current);
  return (
    <MetricSheetContext.Provider value={open}>
      {children}
      {reference !== undefined && (
        <MetricSheet
          reference={reference}
          // The figure's own days. The sheet is of the metric alone, so an actual
          // keeps today here, also where its block set it against a plan.
          filters={figureFilters(filters, filtered, [reference])}
          parameter={parameter}
          opener={opener.current}
          close={() => {
            change(undefined);
          }}
        />
      )}
    </MetricSheetContext.Provider>
  );
}

function CopyKey({ value }: { value: string }) {
  const copy = useMutation({
    mutationFn: () => navigator.clipboard.writeText(value),
  });
  useEffect(() => {
    if (!copy.isSuccess) return;
    const timer = setTimeout(copy.reset, 2000);
    return () => {
      clearTimeout(timer);
    };
  }, [copy.isSuccess, copy.reset]);
  const Icon = copy.isSuccess ? Check : Copy;
  return (
    <button
      type="button"
      className="mb-button"
      onClick={() => {
        copy.mutate();
      }}
    >
      <Icon size={14} aria-hidden="true" />
      {copy.isSuccess ? "Copied" : "Copy key"}
      {copy.isError && <span role="alert"> Could not copy.</span>}
    </button>
  );
}

const VERDICT_CLASS = {
  better: "text-better",
  worse: "text-worse",
  flat: "text-ink-secondary",
  none: "text-ink-secondary",
} as const;

/** The value over the page's period and its change, from the same query a tile makes. */
function SheetValue({
  reference,
  filters,
  parameter,
}: {
  reference: SheetMetric;
  filters: PageFilters;
  parameter: Parameter;
}) {
  const tile = useQuery(tileQuery(reference, filters, parameter, false));
  const brand = useQuery(brandQuery);
  if (isHidden(tile.error)) return <NotVisible />;
  if (tile.error) return <BlockFailure error={tile.error} />;
  if (tile.data === undefined || brand.data === undefined)
    return <BlockSkeleton what="the value" shape="card" />;
  const { value, comparison, format, direction } = tile.data;
  // The change is of the complete days, where the number holds more.
  const base = changeBase(tile.data);
  const until = changeUntil(filters, brand.data.locale);
  const delta = base !== null && comparison !== null ? base - comparison : null;
  const percent =
    delta !== null && comparison !== null && comparison !== 0
      ? delta / Math.abs(comparison)
      : null;
  const result =
    delta === null
      ? null
      : verdict(
          delta,
          direction,
          percent,
          changeRoundsToZero(delta, percent, format, brand.data),
        );
  // As on its tile: a status at the headline, its change muted.
  const status = formatStatus(value, format);
  const quietChange =
    status === null
      ? null
      : statusChange(base, comparison, format, filters.compare, brand.data);
  return (
    <div className="grid gap-1">
      <div
        data-sheet-value
        className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-card bg-sunken px-3 py-2"
      >
        <strong
          data-headline={status === null ? undefined : HEADLINE_STATUS}
          className={`${status === null ? "" : "mb-kpi-value "}text-title look-numbers tabular-nums`}
        >
          <StatusChip status={status} figure={showsFigure(value, format)}>
            {value === null ? (
              "No value"
            ) : (
              <RowsNumber
                target={pageTarget(reference, {
                  label: tile.data.label,
                  filters,
                  parameter,
                })}
              >
                {formatValue(value, format, brand.data)}
              </RowsNumber>
            )}
          </StatusChip>
        </strong>
        {status !== null
          ? quietChange !== null && (
              <span
                data-sheet-status-change
                className="text-meta text-ink-secondary"
              >
                <StatusChangeLine change={quietChange} />
                {until !== undefined && ` ${until}`}
              </span>
            )
          : delta !== null && (
              <span
                data-verdict={result ?? "none"}
                className={`text-meta tabular-nums ${VERDICT_CLASS[result ?? "none"]}`}
              >
                {changeArrow(delta, result)}
                {formatDifference(delta, format, {
                  ...brand.data,
                  signDisplay: "never",
                })}
                {percent !== null &&
                  ` (${formatValue(Math.abs(percent), "0.0%", brand.data)})`}
                {result !== null && result !== "flat" && ` ${result}`}
                {until !== undefined && ` ${until}`}
              </span>
            )}
      </div>
      <PeriodCaption range={filters.range} comparison={filters.comparison} />
    </div>
  );
}

function MetricSheet({
  reference,
  filters,
  parameter,
  opener,
  close,
}: {
  reference: SheetMetric;
  filters: PageFilters;
  parameter: Parameter;
  opener: HTMLElement | null;
  close: () => void;
}) {
  const key = sheetKey(reference);
  const detail = useQuery(metricQuery(reference.dataset, reference.metric));
  const catalog = useQuery(treeQuery);
  const resolve = useMemo(
    () =>
      catalog.data
        ? operands(catalog.data, reference.dataset, detail.data)
        : null,
    [catalog.data, reference.dataset, detail.data],
  );
  const metric = detail.data;
  const label = metric ? metricName(metric) : sentence(reference.metric);
  const markdown = (text: string) => (
    <ReportMarkdown
      text={text}
      lookup={(entry) => (resolve ? linked(resolve(entry)) : undefined)}
      label={(entry) => resolve?.(entry)?.short}
    />
  );
  const formula = metric?.formula ? arithmetic(metric.formula) : null;
  const tier = metric ? tag(metric.tags, "tier") : undefined;
  const importance = metric ? tag(metric.tags, "importance") : undefined;
  return (
    <SideSheet
      label={label}
      focusKey={key}
      opener={opener}
      onClose={close}
      heading={
        [tier && sentence(tier), importance && sentence(importance)]
          .filter(Boolean)
          .join(" · ") || "Metric"
      }
      footer={
        <>
          <KindLink
            kind="metric"
            values={{ dataset: reference.dataset, name: reference.metric }}
            className="mb-button"
            render={(content) => (
              <Link
                className="mb-button"
                to="/catalog/metrics/$dataset/$metric"
                params={reference}
              >
                {content}
              </Link>
            )}
          >
            View full page
            <ArrowRight aria-hidden="true" size={14} strokeWidth={2} />
          </KindLink>
          <CopyKey value={key} />
        </>
      }
    >
      {detail.error instanceof ApiError &&
      (detail.error.status === 403 || detail.error.status === 404) ? (
        <div className="grid gap-2" data-metric-sheet-hidden={key}>
          <h2 className="text-heading">Not visible to you</h2>
          <p>This metric does not exist, or you do not have access to it.</p>
        </div>
      ) : detail.error || catalog.error ? (
        <ErrorState error={detail.error ?? catalog.error} />
      ) : metric === undefined || resolve === null ? (
        <BlockSkeleton
          what="the metric"
          shape="card"
          waits={[detail, catalog]}
        />
      ) : (
        <div className="grid gap-5" data-metric-sheet={key}>
          <div>
            <h2 className="text-heading" title={metric.name}>
              {label}
            </h2>
            {metric.label !== null && metric.label !== label && (
              <p className="mt-1 text-meta text-ink-muted">{metric.label}</p>
            )}
          </div>
          {metric.definition && (
            <div className="max-w-(--measure)">
              {markdown(metric.definition)}
            </div>
          )}
          <SheetValue
            reference={reference}
            filters={filters}
            parameter={parameter}
          />
          {metric.definition_hidden === true ? (
            <section aria-label="Formula" data-definition-hidden>
              <h3 className="text-meta text-ink-secondary mb-2">Formula</h3>
              <p data-not-visible data-mb-sealed="" className="text-ink-muted">
                {NOT_VISIBLE}
              </p>
            </section>
          ) : (
            (metric.tree_edges?.length || metric.formula?.trim()) && (
              <section aria-label="Formula">
                <h3 className="text-meta text-ink-secondary mb-2">Formula</h3>
                {metric.tree_edges?.length ? (
                  <div className="space-y-2">
                    <TreeFormula
                      metric={{ name: metric.name, label }}
                      edges={metric.tree_edges}
                    />
                    {metric.formula?.trim() && formula === null && (
                      <div className="max-w-(--measure)">
                        {markdown(metric.formula)}
                      </div>
                    )}
                  </div>
                ) : formula === null ? (
                  markdown(metric.formula ?? "")
                ) : (
                  <Formula aql={formula} resolve={shortly(resolve)} />
                )}
              </section>
            )
          )}
          <SheetSections
            metric={metric}
            markdown={markdown}
            nameOf={nameFrom(resolve)}
          />
          <section aria-label="Who may see it">
            <h3 className="text-meta text-ink-secondary mb-2">
              Who may see it
            </h3>
            <p>{metric.who_may_see ?? "Not written yet."}</p>
          </section>
          <SheetOwner
            name={qualifiedMetricName(reference.dataset, reference.metric)}
            team={tag(metric.tags, "owner")}
            sampleOwner={metric.demo_business_owner}
          />
        </div>
      )}
    </SideSheet>
  );
}

/** The sheet's owner, left out for a metric the api keeps no owners for. */
function SheetOwner(props: {
  name: string;
  team?: string;
  sampleOwner?: string;
}) {
  if (useUnlisted(props.name)) return null;
  return (
    <section aria-label="Business owner">
      <h3 className="text-meta text-ink-secondary mb-2">Business owner</h3>
      <p>
        <OwnerFact {...props} />
      </p>
    </section>
  );
}
