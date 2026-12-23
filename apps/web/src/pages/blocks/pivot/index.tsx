import { PictureChoice } from "../block-image";
import { ColumnParts } from "../column-parts";
import { DownloadCsv } from "../download-csv";
import { useQueries, useQuery } from "@tanstack/react-query";
import { figureId } from "@metrics-book/charts/block-view";
import {
  partNames,
  pivotDataset,
  pivotHeading,
  pivotMetricPlanned,
  pivotOf,
  pivotParts,
  pivotText,
  ANONYMOUS_PIVOT_CELLS,
  PIVOT_MAX_CELLS,
  type Pivot,
  type PivotPart,
} from "@metrics-book/charts/page-queries";
import { Explained } from "../../../shell/explained";
import { brandQuery } from "../../../shell/brand";
import { Loading } from "../../../shell/states";
import { readable } from "../../../shell/text";
import { RowsNumber } from "../../../rows/number";
import {
  groupFilter,
  pageTarget,
  type RowsFilter,
  type RowsTarget,
} from "../../../rows/open";
import { useBlockView } from "../../block-choices";
import { partSource, useBlockRead, useWithheldParts } from "../../page-read";
import { usePageDefinition } from "../records/data";
import type { PageMetricDescriptors } from "../../data";
import { BlockToolsHint } from "../../hint";
import { BlockReach } from "../../reach";
import { gridValue } from "../../../charts/compact-value";
import { Figure } from "../figure";
import { LargeBlock, LargeViewButton, useLargeView } from "../large-view";
import { MetricSelect } from "../metric-select";
import { useMeanings, type Meanings } from "../../meanings";
import { BlockEmpty, BlockFailure } from "../state";
import type { BlockProps } from "../types";
import { dateWords } from "../../../shell/dates";
import { usePageMetricDescriptors, usePageViewer } from "../../viewer";
import {
  pivotGrid,
  pivotLabel,
  pivotNumber,
  pivotPartQuery,
  type PivotCell,
} from "./data";
import { usePageLabelOf } from "../../value-label";
import { usePageNameOf, usePageValueNames } from "../../value-names";
import { NO_VALUE_MARK } from "../no-value";
import "./pivot.css";

/**
 * One metric by two dimensions: rows down, columns across, each cell coloured
 * by its value. One metric shows at a time; the others are a picker.
 */
export default function PivotBlock(props: BlockProps) {
  const { inputs, filters, parameter } = props;
  const pivot = pivotOf(inputs);
  const page = usePageDefinition();
  const viewer = usePageViewer(true);
  const descriptors = usePageMetricDescriptors(viewer);
  const read = useBlockRead();
  const brand = useQuery(brandQuery);
  const large = useLargeView();
  const [chosen, setChosen] = useBlockView("pivot", "metric");
  const meanings = useMeanings(viewer);
  const metrics = pivot?.metrics ?? [];
  const parts = metrics.map((_, at) => partNames.pivot(at, "cells"));
  const held = useWithheldParts(read, parts);
  const withheld = new Set(
    parts.flatMap((part, at) => (held?.has(part) ? [at] : [])),
  );
  // A metric withheld from this reader is left out of the picker; when every
  // one is, the first one's refusal shows.
  const open = metrics.flatMap((_, at) => (withheld.has(at) ? [] : [at]));
  const picked = metrics.findIndex((each) => figureId(each) === chosen);
  const index = open.includes(picked) ? picked : (open[0] ?? 0);
  // The page read answers the metric the pivot opens on; a picked one reads
  // its own, as a trend's other tabs do.
  const planned = open.length === 0 || pivotMetricPlanned(index, withheld);
  const answers = useQueries({
    queries: pivotParts(pivot ?? { totals: false }).map((part) => {
      const query = pivotPartQuery(
        inputs,
        index,
        part,
        filters,
        parameter,
        viewer ?? undefined,
        descriptors,
        planned
          ? partSource(read ?? undefined, partNames.pivot(index, part))
          : undefined,
      );
      // Until the read says what it withholds, a picked metric may be the one
      // it answers, so nothing is asked for beside it.
      return viewer == null || read === null || (!planned && held === null)
        ? { ...query, enabled: false }
        : query;
    }),
  });
  if (pivot === null)
    return (
      <BlockFailure
        error={
          new Error(
            "The pivot needs rows and columns as model.field dimensions and at least one metric. Run mb check.",
          )
        }
      />
    );
  const error =
    answers.find((answer) => answer.error)?.error ?? brand.error ?? null;
  const [cells, ...totals] = answers.map((answer) => answer.data);
  const { data: numbers } = brand;
  const ready =
    error === null &&
    cells !== undefined &&
    numbers !== undefined &&
    !totals.includes(undefined);
  const csv =
    typeof inputs.csv === "boolean" ? inputs.csv : (page?.csv ?? true);
  const picker = (
    <MetricPicker
      pivot={pivot}
      open={open}
      index={index}
      choose={(next) => {
        const metric = metrics[next];
        setChosen(metric && figureId(metric));
      }}
      descriptors={descriptors}
      meanings={meanings}
    />
  );
  // The picker stays while a picked metric reads, and when it fails.
  const view = (whole: boolean) => (
    <div className="space-y-3">
      <div data-tools className="flex flex-wrap items-center gap-3">
        {picker}
        <div className="ml-auto flex items-center gap-2 empty:hidden">
          <BlockReach />
          {ready && cells.cells.length > 0 && (
            <DownloadCsv csv={csv ? cells.csv : undefined} />
          )}
          {!whole && (
            <>
              <BlockToolsHint />
              <LargeViewButton
                large={large}
                disabled={!ready || cells.cells.length === 0}
              />
            </>
          )}
        </div>
      </div>
      {open.length > 1 && (
        <PictureChoice>{pivotName(pivot.metrics[index])}</PictureChoice>
      )}
      {error ? (
        <BlockFailure error={error} />
      ) : !ready ? (
        <Loading what="the pivot" />
      ) : cells.cells.length === 0 ? (
        <BlockEmpty
          filtered
          dated={cells.date !== null}
          nothing={metrics.length === 1}
        />
      ) : (
        <PivotGrid
          pivot={pivot}
          meanings={meanings}
          metric={pivot.metrics[index]?.metric ?? ""}
          label={pivot.metrics[index]?.label}
          cells={cells.cells}
          partial={cells.partial}
          truncated={cells.truncated}
          limit={cells.limit}
          capped={cells.capped}
          totals={
            pivot.totals
              ? {
                  rows: totals[0]?.cells ?? [],
                  columns: totals[1]?.cells ?? [],
                  grand: totals[2]?.cells ?? [],
                }
              : null
          }
          format={(value) => pivotText(value, cells.format, numbers)}
          short={(value) =>
            cells.short ? gridValue(value, cells.format, numbers) : null
          }
          rowsOf={(groups) => {
            const ref = pivot.metrics[index];
            const dataset = pivotDataset(pivot);
            // An answer kept from before this does not say its date.
            if (
              ref === undefined ||
              dataset === null ||
              (cells.date as string | null | undefined) === undefined
            )
              return null;
            return pageTarget(
              { dataset, metric: ref.metric },
              {
                label: pivotName(ref),
                filters,
                parameter,
                // A metric without a date is read without the page's period.
                range: cells.date === null ? null : filters.range,
                groups,
              },
            );
          }}
        />
      )}
    </div>
  );
  return (
    <LargeBlock
      large={large}
      title={pivotCaption(pivot, pivotName(pivot.metrics[index]))}
    >
      {view}
    </LargeBlock>
  );
}

/** A pivot's metric as the block says it: its label, else its name in words. */
const pivotName = (ref: Pivot["metrics"][number] | undefined) =>
  ref?.label ?? readable(ref?.metric ?? "");

const pivotCaption = (pivot: Pick<Pivot, "rows" | "columns">, name: string) =>
  `${name} by ${pivotHeading(pivot.rows).toLowerCase()} and ${pivotHeading(pivot.columns).toLowerCase()}`;

export function MetricPicker({
  pivot,
  open,
  index,
  choose,
  descriptors,
  meanings,
}: {
  pivot: Pivot;
  /** The places of the metrics this reader may pick. */
  open: readonly number[];
  index: number;
  choose: (index: number) => void;
  descriptors: PageMetricDescriptors | undefined;
  meanings: Meanings;
}) {
  const metrics = pivot.metrics.flatMap((each, at) =>
    open.includes(at) ? [{ ...each, at }] : [],
  );
  if (metrics.length < 2) return null;
  const fullName = (each: Pivot["metrics"][number]) =>
    descriptors?.[`${each.dataset}.${each.metric}`]?.label ??
    readable(each.metric);
  const meaningOf = (each: Pivot["metrics"][number] | undefined) =>
    each && meanings.metric(each.dataset, each.metric, fullName(each));
  const titleOf = (each: Pivot["metrics"][number] | undefined) =>
    each && meaningOf(each) === undefined
      ? each.label === undefined
        ? each.metric
        : fullName(each)
      : undefined;
  if (metrics.length > 3)
    return (
      <MetricSelect
        label="Metric"
        meaning={meaningOf(pivot.metrics[index])}
        title={titleOf(pivot.metrics[index])}
        labelClass="flex min-w-0 max-w-full items-center gap-2 text-meta text-ink-secondary"
        className="min-w-0 max-w-full"
        value={index}
        onChange={(event) => {
          choose(Number(event.target.value));
        }}
      >
        {metrics.map(({ at, ...each }) => (
          <option key={each.metric} value={at}>
            {pivotName(each)}
          </option>
        ))}
      </MetricSelect>
    );
  return (
    <div
      role="tablist"
      aria-label="Metric"
      className="mb-segmented max-w-full flex-wrap"
    >
      {metrics.map(({ at, ...each }) => (
        <button
          key={each.metric}
          type="button"
          role="tab"
          title={titleOf(each)}
          aria-selected={at === index}
          onClick={() => {
            choose(at);
          }}
        >
          <Explained meaning={meaningOf(each)}>{pivotName(each)}</Explained>
        </button>
      ))}
    </div>
  );
}

/**
 * The grid: a table that scrolls sideways inside its card, its row headings
 * held at the left edge. Narrow, as on a phone, each row is a list of its
 * columns' values instead (pivot.css), so nothing scrolls sideways. A cell
 * with no answer row stays empty, never 0, and only numbers take a colour.
 * The roles are spelled out because a table drawn as a list loses them in
 * some browsers.
 */
export function PivotGrid({
  pivot,
  metric,
  label,
  cells,
  partial,
  truncated,
  limit = PIVOT_MAX_CELLS,
  capped = false,
  totals,
  format,
  short = () => null,
  rowsOf = () => null,
  meanings,
}: {
  pivot: Pick<Pivot, "rows" | "columns" | "heat">;
  metric: string;
  label?: string | undefined;
  cells: readonly PivotCell[];
  /** The browser read only the first rows of the answer. */
  partial: boolean;
  /** The answer stopped at its cell limit, so its CSV did too. */
  truncated: boolean;
  /** The cells that limit is, when it is not the signed-in one. */
  limit?: number;
  /** The public demo's cap on cells cut the answer. */
  capped?: boolean;
  totals: {
    rows: readonly PivotCell[];
    columns: readonly PivotCell[];
    grand: readonly PivotCell[];
  } | null;
  format: (value: unknown) => string;
  /** The short form of a large number, null for one that stands in full. */
  short?: (value: number) => string | null;
  /** The number of some groups as one that opens its rows. */
  rowsOf?: (groups: readonly RowsFilter[]) => RowsTarget | null;
  meanings?: Meanings;
}) {
  const labelOf = usePageLabelOf();
  const nameOf = usePageNameOf();
  const valueNames = usePageValueNames();
  /** A cell's number, opening its rows when its labels can find them. */
  const number = (cell: PivotCell | undefined, by: PivotPart) => {
    const text = format(cell?.v);
    const value = cell === undefined ? null : pivotNumber(cell.v);
    if (cell === undefined || value === null) return text;
    const groups = [
      ...(by === "cells" || by === "rows"
        ? [groupFilter(pivot.rows, cell.r)]
        : []),
      ...(by === "cells" || by === "columns"
        ? [groupFilter(pivot.columns, cell.c)]
        : []),
    ];
    const known = groups.filter((group) => group !== null);
    return (
      <RowsNumber
        target={known.length === groups.length ? rowsOf(known) : null}
      >
        <Figure full={text} short={short(value)} />
      </RowsNumber>
    );
  };
  // A capped read holds the first rows of an answer sorted by row, too.
  const first = partial || capped;
  const grid = pivotGrid(cells, {
    partial: first,
    rowOrder: valueNames[pivot.rows]?.order,
    columnOrder: valueNames[pivot.columns]?.order,
    // The column totals are read in full, so they name every column.
    columnLabels: totals?.columns.map((cell) => pivotLabel(cell.c)),
  });
  // A date axis reads as a trend's axis writes it (see `dateWords`), where the
  // project gave its values no names; the stored values stay the keys.
  const rowDates = dateWords(grid.rows, { groups: true });
  const columnDates = dateWords(grid.columns, { groups: true });
  const columnNames = grid.columns.map(
    (column) => columnDates?.(column) ?? nameOf(column, pivot.columns),
  );
  const byRow = new Map(
    (totals?.rows ?? []).map((cell) => [pivotLabel(cell.r), cell]),
  );
  const byColumn = new Map(
    (totals?.columns ?? []).map((cell) => [pivotLabel(cell.c), cell]),
  );
  // A partial read stopped at a row past the cap, so rows are cut.
  const cutRows = first || grid.cut.rows > grid.rows.length;
  const cutColumns = grid.cut.columns > grid.columns.length;
  // The Total covers the columns past the grid's cap too.
  const allColumns =
    cutColumns && grid.columnsKnown
      ? `Total, all ${String(grid.cut.columns)} columns`
      : "Total, all columns";
  const caption = pivotCaption(pivot, label ?? readable(metric));
  const axis = (field: string) => {
    const meaning = meanings?.dimension(field, pivotHeading(field));
    return (
      <span
        className="mb-pivot-axis"
        title={meaning === undefined ? field : undefined}
      >
        <Explained alone meaning={meaning}>
          {pivotHeading(field)}
        </Explained>
      </span>
    );
  };
  return (
    <div className="space-y-2">
      {capped && (
        <p className="text-meta text-ink-secondary" data-pivot-capped>
          The public demo shows the first{" "}
          {ANONYMOUS_PIVOT_CELLS.toLocaleString("en-US")} cells of this pivot.
          Narrow the period or a filter to see the rest.
        </p>
      )}
      {(cutRows || cutColumns) && (
        <p className="text-meta text-ink-secondary" data-pivot-cut>
          {`The grid shows ${[
            cutRows
              ? first
                ? `the first ${String(grid.rows.length)} rows`
                : `the first ${String(grid.rows.length)} of ${String(grid.cut.rows)} rows`
              : "",
            cutColumns
              ? grid.columnsKnown
                ? `the first ${String(grid.columns.length)} of ${String(grid.cut.columns)} columns`
                : `the first ${String(grid.columns.length)} columns`
              : "",
          ]
            .filter(Boolean)
            .join(" and ")}; the CSV has ${
            capped
              ? "the demo's cells"
              : truncated
                ? `the first ${limit.toLocaleString("en-US")} cells`
                : "every cell"
          }.${totals ? " Totals cover every row and column." : ""}`}
        </p>
      )}
      <ColumnParts
        columns={columnNames}
        draw={({ from, to, split }) => (
          <div className="mb-pivot-frame">
            <div
              className="mb-pivot"
              // The grid scrolls; a keyboard reaches it to scroll it.
              tabIndex={0}
              role="region"
              aria-label={caption}
            >
              <table role="table" data-heat={pivot.heat ? "on" : "off"}>
                <caption className="sr-only">{caption}</caption>
                <thead role="rowgroup">
                  <tr role="row">
                    <th
                      role="columnheader"
                      scope="col"
                      className="mb-pivot-corner"
                    >
                      {axis(pivot.rows)}
                      {axis(pivot.columns)}
                    </th>
                    {grid.columns.slice(from, to).map((column) => (
                      <th key={column} role="columnheader" scope="col">
                        {columnDates?.(column) ??
                          labelOf(column, pivot.columns, { alone: true })}
                      </th>
                    ))}
                    {totals && (
                      <th
                        role="columnheader"
                        scope="col"
                        className="mb-pivot-total"
                      >
                        {split ? allColumns : "Total"}
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {grid.rows.map((row) => (
                    <tr key={row} role="row">
                      <th role="rowheader" scope="row">
                        {rowDates?.(row) ??
                          labelOf(row, pivot.rows, { alone: true })}
                      </th>
                      {grid.columns.slice(from, to).map((column) => {
                        const label =
                          columnDates?.(column) ??
                          nameOf(column, pivot.columns);
                        const cell = grid.cell(row, column);
                        const value = cell?.v;
                        // A cell with no answer row, or a null one, takes no heat
                        // and no ground of its own: it keeps the grid's surface,
                        // which in dark mode sits inside the ramp, so a mark and
                        // its name say it is empty.
                        if (value == null)
                          return (
                            <td
                              key={column}
                              role="cell"
                              data-label={label}
                              data-empty=""
                              aria-label="No value"
                            >
                              <span aria-hidden="true">{NO_VALUE_MARK}</span>
                            </td>
                          );
                        const step = pivot.heat ? grid.heat(value) : null;
                        return (
                          <td
                            key={column}
                            role="cell"
                            data-label={label}
                            data-step={step ?? undefined}
                            data-text={
                              pivotNumber(value) === null ? "" : undefined
                            }
                          >
                            {number(cell, "cells")}
                          </td>
                        );
                      })}
                      {totals && (
                        <td
                          role="cell"
                          data-label="Total"
                          className="mb-pivot-total"
                        >
                          {number(byRow.get(row), "rows")}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
                {totals && (
                  <tfoot role="rowgroup">
                    <tr role="row">
                      <th role="rowheader" scope="row">
                        Total
                      </th>
                      {grid.columns.slice(from, to).map((column) => (
                        <td
                          key={column}
                          role="cell"
                          data-label={
                            columnDates?.(column) ??
                            nameOf(column, pivot.columns)
                          }
                          className="mb-pivot-total"
                        >
                          {number(byColumn.get(column), "columns")}
                        </td>
                      ))}
                      <td
                        role="cell"
                        data-label="Total"
                        className="mb-pivot-total"
                      >
                        {number(totals.grand[0], "grand")}
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>
        )}
      />
    </div>
  );
}
// Measuring the type check.
