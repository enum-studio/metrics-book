import { shortColumn } from "../../../charts/compact-value";
import { pageCsv } from "../../page-csv";
import { queryOptions } from "@tanstack/react-query";
import { isDecimal } from "@metrics-book/charts";
import {
  ANONYMOUS_PIVOT_CELLS,
  partNames,
  PIVOT_MAX_COLUMNS,
  PIVOT_MAX_ROWS,
  pivotAliases,
  pivotDataset,
  pivotLabel,
  pivotWholeRows,
  pivotOf,
  pivotQuery,
  type PivotPart,
  byValueOrder,
} from "@metrics-book/charts/page-queries";
import { api, ApiError, read } from "../../../api/client";
import { resultPage } from "../../../api/result-page";
import {
  metricDefinition,
  pageRead,
  type PageMetricDescriptors,
} from "../../data";
import type { PageFilters } from "../../filters";
import {
  pagePart,
  readKeyed,
  type PartSource,
  type QueryAnswer,
} from "../../page-read";
import type { PageViewer } from "../../viewer";
import { scopedInput, type Parameter } from "../types";

/** One answered cell or total: its row and column labels where it has them, and its value. */
export type PivotCell = { r?: unknown; c?: unknown; v: unknown };

/**
 * One part of a pivot's metric (`partNames.pivot`): its cells or a total,
 * every page of the answer, with the metric's format and the CSV of the
 * answer. The page read answers the first metric's parts (`source`); a metric
 * the reader picks reads its own.
 */
export const pivotPartQuery = (
  inputs: Readonly<Record<string, unknown>>,
  index: number,
  part: PivotPart,
  filters: PageFilters,
  parameter: Parameter,
  viewer?: PageViewer,
  descriptors?: PageMetricDescriptors,
  source?: PartSource,
) =>
  queryOptions({
    ...readKeyed(
      [
        "pages",
        "pivot",
        inputs,
        index,
        part,
        filters.range,
        filters.input,
        parameter,
        viewer,
        descriptors,
      ],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const anonymous = viewer === "anonymous";
      const pivot = pivotOf(inputs);
      const dataset = pivot === null ? null : pivotDataset(pivot);
      const ref = pivot?.metrics[index];
      if (pivot === null || dataset === null || ref === undefined)
        throw new ApiError(
          422,
          "pages.pivot_dataset",
          "The pivot needs two model.field dimensions, its metrics and one dataset that holds them. Run mb check.",
        );
      const definition =
        descriptors?.[`${dataset}.${ref.metric}`] ??
        (await metricDefinition(
          client,
          { metric: ref.metric, dataset },
          viewer,
        ));
      const built = pivotQuery(
        pivot,
        ref.metric,
        definition.values?.date ?? null,
        filters.range,
        part,
        { anonymous },
      );
      const alias = pivotAliases(pivot, ref.metric);
      /**
       * The cells of the answer: its first page, then each next one. The
       * grid shows PIVOT_MAX_ROWS rows, so the cells stop once a row past
       * them starts (the rows before it are complete, the answer being
       * sorted by row); the CSV keeps every cell.
       */
      const collect = async (answer: QueryAnswer) => {
        const cells: PivotCell[] = [];
        const seen = new Set<string>();
        const add = (result: QueryAnswer["result"]) => {
          const at = (name: string) => result.fields.indexOf(name);
          for (const row of result.records) {
            const cell: PivotCell = {
              r: row[at(alias.r)],
              c: row[at(alias.c)],
              v: row[at(alias.v)],
            };
            if (part === "cells") {
              seen.add(pivotLabel(cell.r));
              if (seen.size > PIVOT_MAX_ROWS) return false;
            }
            cells.push(cell);
          }
          return true;
        };
        let partial = !add(answer.result);
        let cursor = partial ? null : answer.next_cursor;
        while (answer.result_id !== null && cursor !== null) {
          const next = await resultPage(
            answer.result_id,
            cursor,
            built.page_size,
            signal,
          );
          if (!add(next.result)) partial = true;
          cursor = partial ? null : next.next_cursor;
        }
        return { answer, cells, partial };
      };
      const { answer, cells, partial } =
        source === undefined
          ? // The query and its pages are one page read.
            await pageRead(client, signal, async () =>
              collect(
                await read(
                  api.POST("/api/v1/query", {
                    signal,
                    body: {
                      dataset,
                      aql: built.aql,
                      limit: built.limit,
                      page_size: built.page_size,
                      input: scopedInput(filters.input, parameter),
                    },
                  }),
                ),
              ),
            )
          : await pagePart(
              client,
              source,
              partNames.pivot(index, part),
              signal,
            ).then((first) =>
              first.next_cursor === null
                ? collect(first)
                : pageRead(client, signal, () => collect(first)),
            );
      // The answer stopped at its cell limit: the last row it holds may be
      // cut through. The answer is sorted by row, so that row is dropped,
      // unless it is the only row there is. The anonymous demo also cuts the
      // answer at its own cap.
      const limited = part === "cells" && answer.total_rows >= built.limit;
      const capped =
        anonymous && part === "cells" && cells.length > ANONYMOUS_PIVOT_CELLS;
      if (capped) {
        const last = pivotLabel(cells[ANONYMOUS_PIVOT_CELLS - 1]?.r);
        const cut = pivotLabel(cells[ANONYMOUS_PIVOT_CELLS]?.r) === last;
        cells.length = ANONYMOUS_PIVOT_CELLS;
        const whole = cut
          ? cells.filter((cell) => pivotLabel(cell.r) !== last)
          : cells;
        if (whole.length > 0) cells.splice(0, cells.length, ...whole);
      } else if (limited && !partial && cells.length > 0) {
        // An answer of exactly the limit that ends on a complete row loses
        // that row too: a cut and a fit look the same at the limit.
        cells.splice(0, cells.length, ...pivotWholeRows(cells));
      }
      return {
        cells,
        // The grid reads fewer rows than the answer holds.
        partial,
        capped,
        // The answer itself stopped at its limit, and so does its CSV.
        truncated: answer.total_rows >= built.limit,
        // The cells the answer and its CSV stop at.
        // The anonymous limit counts one detection cell more than it shows.
        limit: anonymous ? ANONYMOUS_PIVOT_CELLS : built.limit,
        format: definition.format ?? null,
        /** Whether the numbers stand short, 9.03M. The totals follow the cells. */
        short: shortColumn(
          definition.tags,
          cells.map(({ v }) => v),
        ),
        /** The field the page's period is on; null when it holds none. */
        date: definition.values?.date ?? null,
        csv: pageCsv(answer, source, partNames.pivot(index, part)),
      };
    },
  });

export { pivotLabel };

const byLabel = (left: string, right: string) =>
  left.localeCompare(right, undefined, { numeric: true });

/** A value as a number when it is one or decimal text, else null. */
export const pivotNumber = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && isDecimal(value)) return Number(value);
  return null;
};

/** The heat steps a cell's colour comes from: 0, the lowest shown, to this. */
export const HEAT_STEPS = 6;

/**
 * The grid the block draws: row and column headings cut at their caps, each
 * shown cell's value by `row column`, and each number's heat step against
 * the lowest and highest number shown.
 *
 * A complete read sorts both headings by the project's `value_order` of their
 * field, then by label. A `partial` read holds only the first rows of an answer
 * sorted by row, so its rows keep the answer's order unless their field has a
 * declared one, which only reorders the rows already taken. Its columns
 * come from `columnLabels` when the pivot's column totals give them in full;
 * without them the grid knows only the columns of the rows it read
 * (`columnsKnown` is false).
 */
export function pivotGrid(
  cells: readonly PivotCell[],
  options: {
    partial?: boolean;
    columnLabels?: readonly string[];
    rowOrder?: readonly string[] | undefined;
    columnOrder?: readonly string[] | undefined;
  } = {},
) {
  const partial = options.partial === true;
  const rowLabels = [...new Set(cells.map((cell) => pivotLabel(cell.r)))];
  const byRow = byValueOrder(options.rowOrder, byLabel);
  const rowsAll = partial ? rowLabels : rowLabels.sort(byRow);
  const columnsFull = partial && options.columnLabels !== undefined;
  const columnsAll = [
    ...new Set(
      columnsFull
        ? (options.columnLabels ?? [])
        : cells.map((cell) => pivotLabel(cell.c)),
    ),
  ].sort(byValueOrder(options.columnOrder, byLabel));
  const taken = rowsAll.slice(0, PIVOT_MAX_ROWS);
  const rows = partial && options.rowOrder ? taken.sort(byRow) : taken;
  const columns = columnsAll.slice(0, PIVOT_MAX_COLUMNS);
  const shownRows = new Set(rows);
  const shownColumns = new Set(columns);
  const values = new Map<string, PivotCell>();
  for (const cell of cells) {
    const row = pivotLabel(cell.r);
    const column = pivotLabel(cell.c);
    if (shownRows.has(row) && shownColumns.has(column))
      values.set(key(row, column), cell);
  }
  const numbers = [...values.values()].flatMap(({ v }) => pivotNumber(v) ?? []);
  const low = Math.min(...numbers);
  const high = Math.max(...numbers);
  const heat = (value: unknown): number | null => {
    const number = pivotNumber(value);
    if (number === null) return null;
    if (high === low) return Math.round(HEAT_STEPS / 2);
    return Math.round(((number - low) / (high - low)) * HEAT_STEPS);
  };
  return {
    rows,
    columns,
    cut: { rows: rowsAll.length, columns: columnsAll.length },
    /** Whether `cut.columns` counts every column of the answer. */
    columnsKnown: !partial || columnsFull,
    value: (row: string, column: string) => values.get(key(row, column))?.v,
    has: (row: string, column: string) => values.has(key(row, column)),
    /** The answer's own cell, whose labels are the values it was read by. */
    cell: (row: string, column: string) => values.get(key(row, column)),
    heat,
  };
}
const key = (row: string, column: string) => `${row}\u0000${column}`;
