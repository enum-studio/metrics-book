import {
  tableSortName,
  type FigureFilter,
} from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { metricQuery } from "../../../catalog/metric/queries";
import { Explained } from "../../../shell/explained";
import { SideSheet } from "../../../shell/side-sheet";
import { BlockSays } from "../../../shell/states";
import { readable } from "../../../shell/text";
import { KeepsItsOwn } from "../../block-address";
import { BlockChoicesContext } from "../../block-choices";
import { PageFailures } from "../../failures";
import {
  TREND_GRAINS,
  trendGrain,
  type PageFilters,
  type QueryInput,
} from "../../filters";
import { ToolsHint } from "../../hint";
import { useMeanings } from "../../meanings";
import {
  BlockIdContext,
  PageReadContext,
  type Unapplied,
} from "../../page-read";
import { ReachMark } from "../../reach";
import { ClearFilters, Narrowed } from "../../use-filters";
import { usePageViewer } from "../../viewer";
import { CsvScope } from "../block-csv";
import { PictureScope } from "../block-image";
import { PeriodCaption } from "../guide/value";
import { BlockSkeleton } from "../skeleton";
import Trend, { MetricChoice } from "../trend";
import type { BlockProps } from "../types";
import Table from ".";
import { columnsOf } from "./data";
import type { RowSplit } from "./row-menu";

/** A metric of the table as the sheet reads it for one row. */
export type RowSheetMetric = {
  /** The column's own text (`figureAql`). */
  id: string;
  /** The metric as a block's inputs name it. */
  entry: {
    metric: string;
    dataset: string;
    where?: readonly FigureFilter[];
    label?: string;
  };
  /** The column's heading. */
  name: string;
  /** What the row is called that `filters` find. */
  row: string;
  /** The table reads it on a date, over the page's period: a line can, and its parts do. */
  dated: boolean;
  /** Its dataset is the one the table's rows are of. */
  main: boolean;
  /** What it does not follow of the page's filters and period, as its column says. */
  unapplied: readonly Unapplied[];
  /** What finds the row, as the page's filters say it. */
  filters: QueryInput["filters"];
};

/** One row's trend, or its parts by a dimension. */
export type RowSheetView = {
  by?: RowSplit;
  metrics: readonly RowSheetMetric[];
  /** The metric it opens on, by `id`: the first without one. */
  start?: string | undefined;
};

/**
 * A block on a page, read by itself: what the page's own block around it said,
 * counted, kept or was read with is not this one's. Every number here goes
 * through the ordinary query route with the reader's own access, as a filter
 * they set themselves would.
 */
function OnItsOwn({ children }: { children: ReactNode }) {
  return (
    <PageReadContext.Provider value={undefined}>
      <BlockIdContext.Provider value={undefined}>
        <BlockChoicesContext.Provider value={NO_CHOICES}>
          <BlockSays.Provider value={undefined}>
            <PageFailures.Provider value={undefined}>
              <ClearFilters.Provider value={undefined}>
                <Narrowed.Provider value={true}>
                  <ToolsHint.Provider value={undefined}>
                    <PictureScope.Provider value={undefined}>
                      <CsvScope>
                        <KeepsItsOwn>{children}</KeepsItsOwn>
                      </CsvScope>
                    </PictureScope.Provider>
                  </ToolsHint.Provider>
                </Narrowed.Provider>
              </ClearFilters.Provider>
            </PageFailures.Provider>
          </BlockSays.Provider>
        </BlockChoicesContext.Provider>
      </BlockIdContext.Provider>
    </PageReadContext.Provider>
  );
}
const NO_CHOICES = { chosen: {} };

/** The line of one metric, in the step that suits the period and no finer than the metric is kept at. */
function RowTrend({
  entry,
  ...props
}: Omit<BlockProps, "inputs" | "width"> & { entry: RowSheetMetric["entry"] }) {
  const kept = useQuery(metricQuery(entry.dataset, entry.metric));
  if (kept.isPending) return <BlockSkeleton what="the trend" shape="trend" />;
  const finest = TREND_GRAINS.find((each) => each === kept.data?.values?.grain);
  const own = trendGrain({ finest_grain: finest }, props.filters);
  const grain =
    finest !== undefined &&
    TREND_GRAINS.indexOf(own) < TREND_GRAINS.indexOf(finest)
      ? finest
      : own;
  return (
    <Trend
      {...props}
      width="full"
      inputs={{
        metrics: [entry],
        grain,
        finest_grain: finest,
        annotations: false,
        csv: false,
      }}
    />
  );
}

/**
 * The side sheet a row's menu opens: one row, one of the table's metrics, and
 * its line over the page's period or its parts by another dimension.
 */
export default function RowSheet({
  by,
  metrics,
  start,
  filters,
  close,
  ...props
}: RowSheetView &
  Pick<BlockProps, "filters" | "parameter" | "theme"> & {
    close: () => void;
  }) {
  const [chosen, setChosen] = useState(() =>
    Math.max(
      0,
      metrics.findIndex(({ id }) => id === start),
    ),
  );
  const meanings = useMeanings(usePageViewer(true), true);
  const metric = metrics[chosen];
  if (metric === undefined) return null;
  const meaningOf = ({ entry }: RowSheetMetric) =>
    meanings.metric(entry.dataset, entry.metric, readable(entry.metric));
  const own: PageFilters = {
    ...filters,
    input: {
      ...filters.input,
      filters: [...filters.input.filters, ...metric.filters],
    },
  };
  const key = JSON.stringify([metric.id, metric.entry.dataset]);
  const column = {
    ...metric.entry,
    // Without a period there is nothing to compare with.
    ...(metric.dated && { change: "percent" }),
  };
  const [, sorted] = columnsOf({ rows: by?.field, columns: [column] });
  return (
    <SideSheet
      label={`${metric.row}: ${by === undefined ? "over time" : `by ${by.words}`}`}
      heading={by === undefined ? "Over time" : `By ${by.words}`}
      opener={null}
      onClose={close}
    >
      <div className="grid gap-4" data-row-sheet={by?.field ?? "trend"}>
        <div>
          <h2 className="text-heading break-words">{metric.row}</h2>
          {metric.dated && (
            <PeriodCaption
              range={filters.range}
              comparison={filters.comparison}
            />
          )}
        </div>
        {metrics.length > 1 && (
          <MetricChoice
            chosen={chosen}
            choose={setChosen}
            choices={metrics.map((each) => ({
              id: JSON.stringify([each.id, each.entry.dataset]),
              name: each.name,
              about: each.name,
              meaning: meaningOf(each),
            }))}
          />
        )}
        {/* A table of parts heads its one column with the name. */}
        {((metrics.length === 1 && by === undefined) ||
          metric.unapplied.length > 0) && (
          <p className="font-medium">
            <Explained alone meaning={meaningOf(metric)}>
              {metric.name}
            </Explained>
            <ReachMark
              name={metric.name}
              entries={metric.unapplied}
              side="after"
            />
          </p>
        )}
        <OnItsOwn key={key}>
          {by === undefined ? (
            <RowTrend {...props} filters={own} entry={metric.entry} />
          ) : (
            <Table
              {...props}
              width="full"
              filters={own}
              inputs={{
                rows: by.field,
                dataset: metric.entry.dataset,
                columns: [column],
                sort: sorted === undefined ? undefined : tableSortName(sorted),
                // One split, so an answer that repeats the row's whole number
                // for every part is refused (`unappliedTableSplit`), also where
                // no change beside the number asks for it.
                splits: [{ rows: by.field }],
                page_size: 10,
                csv: false,
                menu: false,
                // Its table read it over every date, whatever date the metric has.
                ...(!metric.dated && { period: false }),
              }}
            />
          )}
        </OnItsOwn>
      </div>
    </SideSheet>
  );
}
