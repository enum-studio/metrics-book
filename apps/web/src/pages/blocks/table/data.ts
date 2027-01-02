import { shortColumn } from "../../../charts/compact-value";
import { pageCsv, type PageCsv } from "../../page-csv";
import { askedApart } from "../../apart";
import { csvText } from "../csv";
import {
  QueryObserver,
  queryOptions,
  type QueryClient,
} from "@tanstack/react-query";
import { cacheQuery } from "../../../api/answer-cache";
import { api, ApiError, read } from "../../../api/client";
import { resultPage } from "../../../api/result-page";
import { treeQuery } from "../../../api/catalog";
import {
  metricDefinition,
  pageRead,
  type PageMetricDescriptors,
} from "../../data";
import { readBy } from "../../metric-reads";
import {
  ANONYMOUS_TABLE_ROWS,
  columnsOf,
  figureMetric,
  joinTableRows,
  partNames,
  readableAliases,
  readPlansTable,
  checkTableJoinKeys,
  unappliedTableSplit,
  TableJoinError,
  tableColumnsQuery,
  tableComparison,
  tableDataset,
  passOverHidden,
  tableDatasetOrder,
  tableRowUnion,
  tableParts,
  tableQuery as tableAql,
  tableText,
  tableWaiting,
  tableWithout,
  tableRowsFilter,
  tableRowsRefused,
  tableTotal,
  tableTotalChanges,
  tableTotalLabel,
  tableTotalQuery,
  tableTotals,
  withTableChanges,
  type TableColumn,
  type TableSchema,
  type TableLayout,
} from "@metrics-book/charts/page-queries";
import {
  checkTableRowKeys,
  tableBreakdown,
  tableBreakdownQueries,
  tablePartsWhole,
  tableRowParts,
  tableRowsStand,
  type PartsGap,
  type TableBreakdown,
  partsText,
} from "@metrics-book/charts/table-breakdown";
import { plansWait, type PageFilters } from "../../filters";
import { inputsOf, scopedInput, type Parameter } from "../types";
import type { PageViewer } from "../../viewer";
import { isLocked, LOCKED_TEXT } from "../../../shell/states";
import { groupFilter, type RowsFilter } from "../../../rows/open";
import {
  pagePart,
  partKey,
  readKeyed,
  type PageReadSnapshot,
  type PartSource,
  type QueryAnswer,
} from "../../page-read";

export { columnsOf };
export type TableRow = Readonly<Record<string, unknown>>;
export { ANONYMOUS_TABLE_ROWS };

const datasetDetail = (dataset: string, signal: AbortSignal) =>
  read(
    api.GET("/api/v1/datasets/{name}", {
      params: { path: { name: dataset } },
      signal,
    }),
  );

async function tableSchema(
  dataset: string,
  signal: AbortSignal,
): Promise<TableSchema> {
  const detail = await datasetDetail(dataset, signal);
  return {
    models: detail.models.map(({ name, fields }) => ({
      name,
      fields: fields.map(({ name, primary_key }) => ({ name, primary_key })),
    })),
    dimensions: detail.dimensions.map(({ name }) => ({ name })),
    metrics: detail.metrics.map(({ name }) => ({ name })),
    truncated: detail.truncated,
  };
}

async function sharedTableSchema(
  client: QueryClient,
  source: PartSource,
  viewer: PageViewer | undefined,
  dataset: string,
  signal: AbortSignal,
): Promise<TableSchema> {
  const options = queryOptions({
    queryKey: [
      "pages",
      "table-schema",
      source.read.key,
      source.read.generation,
      viewer,
      dataset,
    ],
    queryFn: ({ signal }) => tableSchema(dataset, signal),
    staleTime: Infinity,
    retry: false,
    meta: { keep: () => false },
  });
  // Keep the lookup observed while this table needs it. The last observer
  // leaving cancels the shared fetch.
  const observer = new QueryObserver(client, { ...options, enabled: false });
  const stop = observer.subscribe(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const schema = await client.query(options);
    signal.throwIfAborted();
    return schema;
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

/**
 * The read's answer to a table it planned, or undefined when the read ended
 * without one. A table keyed by its record type is planned unless the key
 * changes its query, and only the read, which holds the dataset's schema,
 * knows which.
 */
async function plannedTable(
  client: QueryClient,
  source: PartSource,
  signal: AbortSignal,
) {
  try {
    return await pagePart(client, source, partNames.table, signal);
  } catch (error) {
    const snapshot = client.getQueryData<PageReadSnapshot>(source.read.key);
    if (
      snapshot?.phase === "done" &&
      snapshot.generation === source.read.generation &&
      !snapshot.parts.has(partKey(source.block, partNames.table))
    )
      return undefined;
    throw error;
  }
}

type Fields = readonly { name: string; alias: string }[];

/** A total refused for what it asks, not for a limit, an outage or a broken connection. */
const refusedTotal = (error: unknown): error is ApiError =>
  error instanceof ApiError && [400, 403, 404, 409, 422].includes(error.status);

type Input = ReturnType<typeof scopedInput>;
/** The page's input with one filter more, when there is one. */
const narrowed = (input: Input, narrow?: Input["filters"][number]): Input =>
  narrow === undefined
    ? input
    : { ...input, filters: [...input.filters, narrow] };

/** Every row of an answer by field name: its first page, then each next one. */
async function everyRow(
  signal: AbortSignal,
  answer: QueryAnswer,
  fields: Fields,
) {
  const rows: TableRow[] = [];
  const rawRows: (typeof answer.result.records)[number][] = [];
  const add = (result: typeof answer.result) => {
    rawRows.push(...result.records);
    const positions = fields.map(({ name, alias }) => ({
      name,
      index: result.fields.indexOf(alias),
    }));
    for (const row of result.records)
      rows.push(
        Object.fromEntries(
          positions.map(({ name, index }) => [name, row[index]]),
        ),
      );
  };
  add(answer.result);
  let cursor = answer.next_cursor;
  while (answer.result_id !== null && cursor !== null) {
    const next = await resultPage(answer.result_id, cursor, 1000, signal);
    add(next.result);
    cursor = next.next_cursor;
  }
  const types = Object.fromEntries(
    fields.map((field) => [
      field.name,
      answer.columns.find((column) => column.name === field.alias)
        ?.semantic_type ?? null,
    ]),
  );
  return { answer, fields, rows, rawRows, types };
}

/** Every row of a query the page read did not plan, its pages one page read. */
const queryRows = (
  client: QueryClient,
  signal: AbortSignal,
  {
    dataset,
    aql,
    fields,
    limit,
    page_size,
  }: Pick<TableRead, "dataset" | "aql" | "fields" | "limit" | "page_size">,
  input: Input,
  headers?: Record<string, string>,
) =>
  // The query and its pages are one page read. Nothing inside may call
  // pageRead again: nested reads could fill the allowance and stall.
  pageRead(client, signal, async () =>
    everyRow(
      signal,
      await askedApart(aql, fields, (asked) =>
        read(
          api.POST("/api/v1/query", {
            signal,
            ...(headers !== undefined && { headers }),
            body: {
              dataset,
              aql: asked,
              // One row past the cap tells a cut table from one that fits.
              ...(limit !== undefined && { limit }),
              ...(page_size !== undefined && { page_size }),
              input,
            },
          }),
        ),
      ),
      fields,
    ),
  );

/** One of a table's queries, and how to send it when the page read did not. */
type TableRead = {
  part: string;
  dataset: string;
  aql: string;
  fields: Fields;
  limit?: number;
  page_size?: number;
  /** A filter beside the page's: a Total of the shown rows narrows to their keys. */
  narrow?: ReturnType<typeof scopedInput>["filters"][number];
};

export type TableAnswer = {
  rows: TableRow[];
  capped: boolean;
  data: {
    columns: QueryAnswer["columns"];
    rows: QueryAnswer["result"]["records"];
  };
  key: string;
  /** The Total row, for a table with `totals`; a text or date metric is null. */
  totals?: TableRow;
  /** How many rows a Total of the shown rows (`totals: rows`) covers; absent for a total of every row. */
  totalsOf?: number;
  /** Why a table with `totals: rows` shows no Total row. */
  totalsMissing?: string;
  formats: Record<string, string | null>;
  /** The tags of each metric: a change takes its colour from them, and a count is told from an amount. */
  tags?: Record<string, readonly string[]>;
  /** The columns whose numbers stand short, 9.03M (`shortColumn`). An answer kept from before this has none. */
  short?: readonly string[];
  types: Record<string, string | null>;
  /** The metric columns the read left out, each with its refusal: their cells are empty. */
  withheld?: TableLayout["withheld"];
  /** The columns whose values the reader gets masked (a hash, a rounded figure), by column name. */
  masked?: readonly string[];
  /**
   * What a number's rows are read by: the dataset of a column without its own,
   * the field each dataset's period is on, and the keys a Total of the shown
   * rows is held to. An answer kept from before this has none.
   */
  behind?: {
    dataset: string;
    dates: Readonly<Record<string, string | null>>;
    /** Every dimension the rows were grouped by, shown or not. */
    groups: readonly string[];
    /** Those of them read as text with no value as "": the segments and `mine`. */
    blank: readonly string[];
    narrow?: { field: string; operator: "is"; values: (string | boolean)[] };
  };
  /** The dataset a column without its own reads from, beside `withheld`. */
  dataset?: string;
  /** The stored answer's CSV; null when `tableCsv` writes it from the rows. */
  csv: PageCsv | null;
};

/** What a change column's name starts with, before the metric's own (`columnsOf`). */
const CHANGE = "change:";

/**
 * The CSV of a table the server holds no single result for: one that joins
 * datasets, shows a change, has a Total row or has a column withheld from the
 * reader, which stays empty. Its columns read as the server's CSV writes
 * them: the query's names as headings, and text that a spreadsheet would run
 * as a formula quoted.
 *
 * With a row open (`opened`), the parts follow their row, all of them, under
 * a column of their own beside the row's first. `level` says what each line
 * is, since no sentence can: `parent` (a row whose parts follow), `closed` (a
 * row without its parts), `part`, `overlapping_part` (never to be added up)
 * and `total`. `completeTo` is the last day of the changes, where the numbers
 * beside them hold today.
 */
export function tableCsv(
  {
    rows,
    totals,
    totalsOf,
    types,
  }: Pick<TableAnswer, "rows" | "totals" | "totalsOf" | "types">,
  opened?: TableBreakdown & {
    /** The dimensions a row was grouped by, which its parts share with it. */
    groups: readonly string[];
    /** An open row's parts; undefined for a closed row, or where they could not be read. */
    partsOf: (row: TableRow) => readonly TableRow[] | undefined;
  },
  completeTo?: string,
): string {
  const names = Object.keys(types);
  // A change reads after the metric it belongs to: net_sales, net_sales_change.
  const metrics = names.filter((name) => !name.startsWith(CHANGE));
  const read = new Map(
    readableAliases(metrics).map((alias, index) => [metrics[index], alias]),
  );
  const headings = names.map((name) =>
    name.startsWith(CHANGE)
      ? `${read.get(name.slice(CHANGE.length)) ?? ""}_change`
      : read.get(name),
  );
  const total = names.map((name, index) =>
    index === 0 ? tableTotalLabel(totalsOf) : totals?.[name],
  );
  const line = (row: TableRow) => names.map((name) => row[name]);
  const withPart = (level: string, [first, ...rest]: unknown[], part = "") => [
    level,
    first,
    part,
    ...rest,
  ];
  const lines =
    opened === undefined
      ? [headings, ...rows.map(line), ...(totals === undefined ? [] : [total])]
      : [
          withPart(
            "level",
            headings,
            readableAliases([...metrics, opened.by]).at(-1),
          ),
          ...rows.flatMap((row) => {
            const parts = opened.partsOf(row);
            return [
              withPart(parts === undefined ? "closed" : "parent", line(row)),
              ...(parts ?? []).map((part) =>
                withPart(
                  opened.kind === "one" ? "part" : "overlapping_part",
                  names.map(
                    (name) => (opened.groups.includes(name) ? row : part)[name],
                  ),
                  tableText(part[opened.by]),
                ),
              ),
            ];
          }),
          ...(totals === undefined ? [] : [withPart("total", total)]),
        ];
  const changes = names.some((name) => name.startsWith(CHANGE));
  return csvText(
    changes && completeTo !== undefined
      ? lines.map((each, index) => [
          ...each,
          index === 0 ? "complete_to" : completeTo,
        ])
      : lines,
  );
}

/** The dimensions a table's rows were grouped by, and which read no value as "". */
function groupedBy(
  inputs: Readonly<Record<string, unknown>>,
  groups: readonly string[],
) {
  const { mine, ...segments } = inputsOf(inputs.segments);
  return {
    groups,
    blank: groups.filter(
      (name) => Object.hasOwn(segments, name) || name === mine,
    ),
  };
}

/** Whether no two rows of an answer share their key, worked out once for all its cells. */
const keyedOnce = new WeakMap<TableAnswer, boolean>();
function namesEachRow(answer: TableAnswer): boolean {
  const { rows, key } = answer;
  const known = keyedOnce.get(answer);
  if (known !== undefined) return known;
  const once =
    new Set(rows.map((each) => tableText(each[key]))).size === rows.length;
  keyedOnce.set(answer, once);
  return once;
}

/** The most rows one of a table's queries answers: a table that long may be cut. */
const TABLE_ROWS = 50_000;

/**
 * The filters that find the rows behind one table row's numbers, or null where
 * they cannot be said exactly. A row is every dimension it was grouped by. Its
 * key alone says as much where no other row has it, and another dataset's
 * numbers are read by the key alone.
 */
export function rowFilters(
  row: TableRow,
  answer: TableAnswer,
  dataset: string | undefined,
): RowsFilter[] | null {
  const { rows, capped, key, types, behind } = answer;
  if (behind === undefined) return null;
  const alone =
    (dataset !== undefined && dataset !== behind.dataset) ||
    (!capped && rows.length < TABLE_ROWS && namesEachRow(answer));
  const filters = (alone ? [key] : behind.groups).map((name) =>
    // A moment and a JSON value have no literal, and a blank segment holds the
    // rows without a value beside those whose value is blank.
    ["datetime", "json"].includes(types[name] ?? "") ||
    (behind.blank.includes(name) && row[name] === "")
      ? null
      : groupFilter(name, row[name]),
  );
  const found = filters.filter((filter) => filter !== null);
  return found.length === filters.length ? found : null;
}

/** The columns that show a change, none on a page that compares with nothing. */
const changesOf = (
  inputs: Readonly<Record<string, unknown>>,
  { comparison }: Pick<PageFilters, "comparison">,
) =>
  comparison === null
    ? []
    : columnsOf(inputs).filter(({ change }) => change !== undefined);

export const tableQuery = (
  inputs: Readonly<Record<string, unknown>>,
  filters: PageFilters,
  parameter: Parameter,
  recordKey?: string,
  viewer?: PageViewer,
  descriptors?: PageMetricDescriptors,
  /** The page read's `table` part, whose block's parts answer each query's first page when the read planned this table. */
  source?: PartSource,
) =>
  queryOptions<TableAnswer>({
    ...readKeyed(
      [
        "pages",
        "table",
        inputs,
        filters.range,
        filters.input,
        parameter,
        recordKey,
        viewer,
        descriptors && readBy(descriptors),
        ...(changesOf(inputs, filters).length > 0
          ? [filters.comparison, filters.whole]
          : []),
        // A day that is over can have the same range before and after it is loaded.
        ...(filters.planned?.some((metric) => plansWait(filters, metric))
          ? ["waiting"]
          : []),
      ],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const columns = columnsOf(inputs);
      const metrics = columns.filter((column) => column.kind === "metric");
      const anonymous = viewer === "anonymous";
      const definitionsFor = (main: string) =>
        Promise.all(
          metrics.map(async (column) => {
            const dataset = column.dataset ?? main;
            const metric = figureMetric(column.name);
            return (
              descriptors?.[`${dataset}.${metric}`] ??
              (await metricDefinition(client, { metric, dataset }, viewer))
            );
          }),
        );
      type Definitions = Awaited<ReturnType<typeof definitionsFor>>;
      const dateOf = (defs: Definitions, metric: string | undefined) =>
        defs[metrics.findIndex((column) => column.name === metric)]?.values
          ?.date ?? null;
      /** An answer's rows, its later pages read as one page read. */
      const rowsFrom = (first: QueryAnswer, fields: Fields) =>
        first.next_cursor === null
          ? everyRow(signal, first, fields)
          : pageRead(client, signal, () => everyRow(signal, first, fields));
      /** One query's rows: the page read's answer when it planned this table. */
      const readRows = async (
        planned: boolean,
        { part, dataset, aql, fields, limit, page_size, narrow }: TableRead,
      ) => {
        if (planned && source !== undefined)
          return rowsFrom(await pagePart(client, source, part, signal), fields);
        return queryRows(
          client,
          signal,
          { dataset, aql, fields, limit, page_size },
          narrowed(scopedInput(filters.input, parameter), narrow),
        );
      };
      type Rows = Awaited<ReturnType<typeof everyRow>>;
      /**
       * The whole table from its main query: its other datasets' columns and
       * its totals read beside it, then joined on the row key.
       */
      const collect = async (
        planned: boolean,
        reading: Promise<Rows>,
        layout: TableLayout,
        definitions: Definitions,
      ): Promise<TableAnswer> => {
        // The read left a withheld column out of every query of the table, so
        // its parts here leave it out too. The column stays, with empty cells.
        const withheld = layout.withheld ?? [];
        // So does a plan with no complete day to be compared over.
        const left = [
          ...withheld,
          ...tableWaiting(inputs, filters, layout.dataset),
        ];
        const readable = tableWithout(inputs, left, layout.dataset);
        const parts = tableParts(readable, layout.dataset);
        const empty = Object.fromEntries(
          left
            .filter(
              ({ name }) =>
                !parts.some(({ metrics }) => metrics.includes(name)),
            )
            .map(({ name }) => [name, null]),
        );
        const filled = (row: TableRow): TableRow =>
          left.length === 0 ? row : { ...row, ...empty };
        /** The columns by name, in the order a reader of every one has them. */
        const ordered = (types: Record<string, string | null>) => {
          if (left.length === 0) return types;
          const declared = tableParts(inputs, layout.dataset).flatMap(
            ({ metrics }) => metrics,
          );
          return Object.fromEntries(
            [
              ...Object.keys(types).filter((name) => !declared.includes(name)),
              ...declared.filter((name) => name in types),
            ].map((name) => [name, types[name] ?? null]),
          );
        };
        // Each dataset's period is its first metric's date, withheld or not,
        // as the read dates it.
        const dated = new Map(
          tableParts(inputs, layout.dataset).map(({ dataset, dated }) => [
            dataset,
            dateOf(definitions, dated),
          ]),
        );
        const others = parts.slice(1).map(({ dataset, metrics }) => ({
          metrics,
          query: {
            part: partNames.tableColumns(dataset),
            dataset,
            ...tableColumnsQuery(layout.key, metrics, {
              anonymous,
              date: dated.get(dataset) ?? null,
              range: filters.range,
            }),
          },
        }));
        const changes = changesOf(inputs, filters);
        const { comparison: earlier, whole: complete } = filters;
        const comparing =
          earlier === null
            ? []
            : tableComparison(
                readable,
                layout.dataset,
                layout.key,
                (dataset) => (dated.get(dataset) ?? null) !== null,
              ).map(({ dataset, metrics, changing, beside }) => {
                const options = {
                  anonymous,
                  date: dated.get(dataset) ?? null,
                  beside,
                };
                return {
                  metrics,
                  changing,
                  query: {
                    part: partNames.tableCompared(dataset),
                    dataset,
                    ...tableColumnsQuery(layout.key, metrics, {
                      ...options,
                      range: earlier,
                    }),
                  },
                  whole: complete && {
                    part: partNames.tableWhole(dataset),
                    dataset,
                    ...tableColumnsQuery(layout.key, metrics, {
                      ...options,
                      range: complete,
                    }),
                  },
                };
              });
        /** A change's metric as its catalog entry describes it. */
        const factsOf = (column: TableColumn) => {
          const definition =
            definitions[
              metrics.findIndex(
                (each) =>
                  each.name === column.name && each.dataset === column.dataset,
              )
            ];
          return {
            tags: definition?.tags ?? [],
            format: definition?.format ?? null,
          };
        };
        const over = tableTotals(inputs);
        const answering = parts.filter(({ metrics }) => metrics.length > 0);
        const totalQuery = (
          dataset: string,
          metrics: readonly string[],
          range = filters.range,
        ) =>
          tableTotalQuery(metrics, {
            date: dated.get(dataset) ?? null,
            range,
          });
        /** The comparison period's totals, one query per dataset with a change. */
        const earlierTotals = comparing.flatMap(({ changing, query }) =>
          earlier === null || changing.length === 0
            ? []
            : [
                {
                  part: partNames.tableTotalCompared(query.dataset),
                  dataset: query.dataset,
                  ...totalQuery(query.dataset, changing, earlier),
                },
              ],
        );
        /** Those of the period's complete days, which the changes are of. */
        const wholeTotals = comparing.flatMap(({ changing, query }) =>
          complete === undefined || changing.length === 0
            ? []
            : [
                {
                  part: partNames.tableTotalWhole(query.dataset),
                  dataset: query.dataset,
                  ...totalQuery(query.dataset, changing, complete),
                },
              ],
        );
        const totals =
          over === "all"
            ? answering.map(({ dataset, metrics }) => ({
                part: partNames.tableTotal(dataset),
                dataset,
                ...totalQuery(dataset, metrics),
              }))
            : [];
        const [main, compared, joined, summed, summedBefore, summedWhole] =
          await Promise.all([
            reading,
            Promise.all(
              comparing.map(async ({ metrics, query, whole }) => {
                const [then, now] = await Promise.all([
                  readRows(planned, query),
                  whole && readRows(planned, whole),
                ]);
                return {
                  dataset: query.dataset,
                  answer: then.answer,
                  fields: then.fields,
                  metrics,
                  rows: then.rows,
                  cut: then.rows.length >= query.limit,
                  ...(now &&
                    whole && {
                      whole: {
                        answer: now.answer,
                        fields: now.fields,
                        rows: now.rows,
                        cut: now.rows.length >= whole.limit,
                      },
                    }),
                };
              }),
            ),
            Promise.all(
              others.map(async ({ metrics, query }) => ({
                metrics,
                dataset: query.dataset,
                limit: query.limit,
                ...(await readRows(planned, query)),
              })),
            ),
            Promise.all(totals.map((query) => readRows(planned, query))),
            Promise.all(
              over === "all"
                ? earlierTotals.map((query) => readRows(planned, query))
                : [],
            ),
            Promise.all(
              over === "all"
                ? wholeTotals.map((query) => readRows(planned, query))
                : [],
            ),
          ]);
        const answers = [
          main,
          ...joined,
          ...compared,
          ...compared.flatMap(({ whole }) => (whole ? [whole] : [])),
        ];
        // A column whose values came masked, named so a drawing says so.
        const masked = maskedNames(answers);
        for (const { answer } of answers) {
          const problem = unappliedTableSplit(inputs, answer.warnings);
          if (problem !== undefined) throw new TableJoinError(problem);
        }
        checkTableJoinKeys(layout.key, answers);
        const { rows: found, capped } = tableRowUnion(
          readable,
          layout.key,
          main.rows,
          compared.find(({ dataset }) => dataset === layout.dataset),
          anonymous ? ANONYMOUS_TABLE_ROWS + 1 : TABLE_ROWS,
          anonymous,
        );
        for (const row of found.slice(main.rows.length)) {
          main.rawRows.push(
            main.answer.result.fields.map((alias) => {
              const field = layout.fields.find((each) => each.alias === alias);
              return (
                field === undefined ? null : (row[field.name] ?? null)
              ) as (typeof main.rawRows)[number][number];
            }),
          );
        }
        main.rows = found;
        main.rawRows.length = found.length;
        // A Total of the shown rows needs their keys, so it is read once they
        // are: each dataset's metrics over the period, narrowed to those keys.
        const keyAlias =
          layout.fields.find(({ name }) => name === layout.key)?.alias ?? "";
        const narrowing =
          over === "rows"
            ? tableRowsFilter(layout.key, main.rows, {
                masked:
                  main.answer.masked_fields?.some(
                    ({ field }) => field === keyAlias,
                  ) ?? false,
                type: main.types[layout.key] ?? null,
              })
            : null;
        const rowsFilter =
          narrowing !== null && "filter" in narrowing && main.rows.length > 0
            ? narrowing.filter
            : undefined;
        let totalsMissing =
          narrowing !== null && "missing" in narrowing
            ? narrowing.missing
            : undefined;
        if (rowsFilter !== undefined)
          try {
            const reads = await Promise.allSettled([
              ...answering.map(({ dataset, metrics }) =>
                readRows(false, {
                  part: partNames.tableRowsTotal(dataset),
                  dataset,
                  ...totalQuery(dataset, metrics),
                  narrow: rowsFilter,
                }),
              ),
              ...earlierTotals.map((query) =>
                readRows(false, { ...query, narrow: rowsFilter }),
              ),
              ...wholeTotals.map((query) =>
                readRows(false, { ...query, narrow: rowsFilter }),
              ),
            ]);
            const failed = reads.filter((each) => each.status === "rejected");
            // One dataset's refusal never hides another's outage.
            const first =
              failed.find(({ reason }) => !refusedTotal(reason)) ?? failed[0];
            if (first !== undefined) throw first.reason;
            const answered = reads.flatMap((each) =>
              each.status === "fulfilled" ? [each.value] : [],
            );
            summed.push(...answered.slice(0, answering.length));
            const wholeAt = answering.length + earlierTotals.length;
            summedBefore.push(...answered.slice(answering.length, wholeAt));
            summedWhole.push(...answered.slice(wholeAt));
          } catch (error) {
            // The rows stand without a refused total, which says why. A limit
            // or an outage fails the read instead, so it is tried again and
            // never kept as the table's answer.
            signal.throwIfAborted();
            if (!refusedTotal(error)) throw error;
            totalsMissing = tableRowsRefused(
              isLocked(error) ? LOCKED_TEXT : error.message,
            );
          }
        const formats = Object.fromEntries(
          metrics.map((column, index) => [
            column.name,
            definitions[index]?.format ?? null,
          ]),
        );
        const totalled = (reads: readonly Rows[]) =>
          Object.fromEntries(
            reads.flatMap(({ rows: [row] }) =>
              Object.entries(row ?? {}).map(([name, value]) => [
                name,
                tableTotal(value),
              ]),
            ),
          );
        const total = totalled(summed);
        /** The rows as they show: each change filled in, each withheld cell empty. */
        const changed = (rows: readonly TableRow[]) =>
          (changes.length === 0
            ? rows
            : withTableChanges(
                changes,
                layout.key,
                layout.dataset,
                rows,
                compared,
                factsOf,
                joined,
              )
          ).map(filled);
        const shortOf = (rows: readonly TableRow[]) =>
          [
            ...metrics.map((column) => ({ name: column.name, of: column })),
            ...changes.flatMap(({ name, change }) =>
              change?.as === "number" ? [{ name, of: change.of }] : [],
            ),
          ]
            .filter(({ name, of }) =>
              shortColumn(
                factsOf(of).tags,
                rows.map((row) => row[name]),
              ),
            )
            .map(({ name }) => name);
        /** The columns' types, each change's right after its metric's. */
        const typed = (types: Record<string, string | null>) =>
          Object.fromEntries(
            Object.entries(ordered({ ...types, ...empty })).flatMap(
              ([name, type]) => [
                [name, type],
                ...changes
                  .filter(({ change }) => change?.of.name === name)
                  .map((column) => [column.name, "number"]),
              ],
            ),
          ) as Record<string, string | null>;
        const answer = {
          capped,
          key: layout.key,
          formats,
          tags: Object.fromEntries(
            metrics.map((column) => [column.name, factsOf(column).tags]),
          ),
          behind: {
            dataset: layout.dataset,
            dates: Object.fromEntries(dated),
            ...groupedBy(
              inputs,
              layout.fields
                .map(({ name }) => name)
                .filter((name) => !metrics.some((each) => each.name === name)),
            ),
            ...(rowsFilter !== undefined && { narrow: rowsFilter }),
          },
          ...(withheld.length > 0 && { withheld, dataset: layout.dataset }),
          ...(masked.length > 0 && { masked }),
          ...(over === "rows" && { totalsOf: main.rows.length }),
          ...(totalsMissing !== undefined && { totalsMissing }),
          ...((over === "all" ||
            (rowsFilter !== undefined && totalsMissing === undefined)) && {
            totals: {
              ...total,
              ...tableTotalChanges(
                changes,
                complete === undefined ? total : totalled(summedWhole),
                totalled(summedBefore),
                factsOf,
              ),
            },
          }),
        };
        if (joined.length === 0) {
          const whole = changed(main.rows);
          return {
            ...answer,
            rows: whole,
            short: shortOf(whole),
            data: { columns: main.answer.columns, rows: main.rawRows },
            types: typed(main.types),
            csv:
              over !== null ||
              left.length > 0 ||
              changes.length > 0 ||
              main.answer.joined
                ? null
                : pageCsv(main.answer, source, partNames.table),
          };
        }
        const rows = joinTableRows(layout.key, main.rows, joined);
        const added = joined.flatMap(({ metrics }) => metrics);
        const whole = changed(rows);
        return {
          ...answer,
          rows: whole,
          short: shortOf(whole),
          data: {
            columns: [
              ...main.answer.columns,
              // The first field is the row key the join used.
              ...joined.flatMap(({ answer, fields }) =>
                fields
                  .slice(1)
                  .flatMap(({ name, alias }) =>
                    answer.columns
                      .filter((column) => column.name === alias)
                      .map((column) => ({ ...column, name })),
                  ),
              ),
            ],
            rows: main.rawRows.map((row, index) => [
              ...row,
              ...added.map(
                (name) => (rows[index]?.[name] ?? null) as (typeof row)[number],
              ),
            ]),
          },
          types: typed({
            ...main.types,
            ...Object.fromEntries(
              joined.flatMap(({ metrics, types }) =>
                metrics.map((name) => [name, types[name] ?? null]),
              ),
            ),
          }),
          csv: null,
        };
      };
      // A planned table's layout comes with its answer, so its dataset's
      // schema is read only for a table the read left to read its own.
      if (source !== undefined) {
        const first =
          recordKey === undefined
            ? await pagePart(client, source, partNames.table, signal)
            : await plannedTable(client, source, signal);
        if (first?.table_layout !== undefined) {
          const layout = first.table_layout;
          const definitions = await definitionsFor(layout.dataset);
          return collect(
            true,
            rowsFrom(first, layout.fields),
            layout,
            definitions,
          );
        }
      }
      const named = tableDataset(inputs);
      const all =
        named === undefined
          ? (await client.query(treeQuery)).datasets.map(
              (dataset) => dataset.name,
            )
          : [named];
      const details = new Map<string, Promise<TableSchema>>();
      const detailOf = (dataset: string) => {
        let detail = details.get(dataset);
        if (detail === undefined) {
          signal.throwIfAborted();
          detail =
            source === undefined
              ? datasetDetail(dataset, signal)
              : sharedTableSchema(client, source, viewer, dataset, signal);
          details.set(dataset, detail);
        }
        return detail;
      };
      // A table that names no dataset reads from the first one holding all it
      // reads, its filtered fields too; failing that, the first holding its rows.
      const filterFields = scopedInput(filters.input, parameter).filters.map(
        (filter) => filter.field,
      );
      const names =
        named === undefined
          ? await tableDatasetOrder(inputs, all, detailOf, filterFields)
          : all;
      for (const dataset of names) {
        // An unnamed table passes over only a dataset the reader may not see.
        const detail =
          named === undefined
            ? await detailOf(dataset).catch(passOverHidden)
            : await detailOf(dataset);
        if (detail === undefined) continue;
        const options = {
          entity: parameter !== null,
          recordKey,
          anonymous,
          range: filters.range,
        };
        if (tableAql(inputs, detail, { ...options, date: null }) === null)
          continue;
        const definitions = await definitionsFor(dataset);
        const date = dateOf(definitions, tableParts(inputs, dataset)[0].dated);
        const readable = tableWithout(
          inputs,
          tableWaiting(inputs, filters, dataset),
          dataset,
        );
        const built = tableAql(readable, detail, { ...options, date });
        if (built === null) continue;
        const { aql, key, aliases, measures, limit, page_size } = built;
        // The page read plans the table's query without a record key: a
        // record key that changes the query is read here, and the read,
        // deciding by the same rule, plans nothing for it.
        const planned =
          source !== undefined &&
          readPlansTable(readable, detail, { ...options, date });
        const layout = { dataset, key, fields: [...aliases, ...measures] };
        return collect(
          planned,
          readRows(planned, {
            part: partNames.table,
            dataset,
            aql,
            fields: layout.fields,
            limit,
            page_size,
          }),
          layout,
          definitions,
        );
      }
      throw new Error(
        named === undefined
          ? "The table's row dimension is hidden (hidden: true) or not in a dataset you may read."
          : `The table's dataset ${named} does not hold its row dimension.`,
      );
    },
  });

/**
 * Why a row's parts did not come, in one line under the row; undefined for a
 * failure that another try may get past. Why they are refused names fields and
 * tags, which the reader of a public demo is not told, as in an export. The
 * demo's own limit names neither.
 */
export const partsFailure = (error: Error, by: string, anonymous: boolean) => {
  const unjoined = error instanceof TableJoinError;
  if (
    !unjoined &&
    (!(error instanceof ApiError) ||
      // 0 is a connection that was lost.
      error.status === 0 ||
      error.status >= 500 ||
      error.status === 429)
  )
    return undefined;
  if (anonymous && (unjoined || error.kind !== "demo_result_too_large"))
    return partsText.refused(by);
  return isLocked(error) ? LOCKED_TEXT : error.message;
};

/**
 * The refusals a file can hold: each says what this reader may not see. A limit
 * or an ended sign-in is said on the screen and fails a file. The renderer
 * allows the same ones (PART_REFUSALS in report_previews.py), and only of a
 * query that carries this header. No custom block can send it: the host builds
 * a block's queries and gives it no say over their headers.
 */
export const PART_READ_HEADER = "x-table-part-read";
const PART_REFUSALS: readonly string[] = [
  "masked_field_denied",
  "masked_field_use",
  "policy_tags.lineage_untagged",
  "row_scoped_expression",
  "row_scoped_passthrough",
];
const partsRefused = (error: Error) =>
  error instanceof TableJoinError ||
  (error instanceof ApiError &&
    error.status === 403 &&
    (PART_REFUSALS.includes(error.kind) ||
      // A row rule the query's SQL could not prove, and no other `forbidden`.
      (error.kind === "forbidden" && error.detail?.field === "row_rules")));

/** What every row of a table folds out into, or that one read cannot hold it. */
export type TableBreakdownAnswer =
  | { cut: true }
  | {
      cut: false;
      /** Each row's parts, by `partsKey`, in the answer's own order. */
      parts: ReadonlyMap<string, readonly TableRow[]>;
      /** What the parts of a row do not make up, by `partsKey`. */
      gaps: ReadonlyMap<string, readonly PartsGap[]>;
      /** The finer dimension's semantic type. */
      type: string | null;
      /** The columns of the parts whose values came masked, by field name. */
      masked: readonly string[];
      /** A publish came between the rows and the parts, so no difference is known. */
      moved?: true;
    };

/**
 * The parts of a table's rows, read when a reader opens the first one: the
 * table's own query grouped by the finer dimension too, under the same
 * filters, entity and viewer. It is kept beside the table's answer, whose key
 * names the publish it read, so the parts of a newer one are read again. Until
 * they come the last ones stay, as the table's rows do.
 */
export const tableBreakdownQuery = (
  table: Pick<ReturnType<typeof tableQuery>, "queryKey" | "placeholderData">,
  answer: TableAnswer | undefined,
  inputs: Readonly<Record<string, unknown>>,
  filters: PageFilters,
  parameter: Parameter,
  viewer?: PageViewer,
) =>
  queryOptions<TableBreakdownAnswer>({
    queryKey: [
      ...table.queryKey,
      "breakdown",
      filters.whole,
      filters.comparison,
    ],
    // A refusal stands under its row, so a file with one is still whole.
    meta: { says: partsRefused },
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    placeholderData: (previous, previousQuery) => {
      const { queryKey, placeholderData } = table;
      const last = previousQuery?.queryKey ?? [];
      const keep = placeholderData as
        ((data: unknown, query: unknown) => unknown) | undefined;
      return last.at(-1) === filters.comparison &&
        keep?.(previous, { queryKey: last.slice(0, queryKey.length) }) !==
          undefined
        ? previous
        : undefined;
    },
    queryFn: async ({ client, signal }) => {
      const breakdown = tableBreakdown(inputs);
      if (breakdown === undefined || answer?.behind === undefined)
        throw new TableJoinError("This table has no parts to open.");
      const { by } = breakdown;
      const { key, behind, withheld = [], formats } = answer;
      checkTableRowKeys(answer.rows, key);
      const { dataset } = behind;
      // A column withheld from this reader is in no query, and keeps its
      // empty cells, as in the rows.
      const readable = tableWithout(
        inputs,
        [...withheld, ...tableWaiting(inputs, filters, dataset)],
        dataset,
      );
      const date = behind.dates[dataset] ?? null;
      const anonymous = viewer === "anonymous";
      const { range, comparison, whole } = filters;
      const input = scopedInput(filters.input, parameter);
      const reads = await Promise.all(
        tableBreakdownQueries(
          readable,
          breakdown,
          { dataset, key, date },
          { anonymous, range, comparison, whole },
        ).map(async (query) => ({
          dataset,
          metrics: query.metrics,
          cut: false,
          limit: query.limit,
          ...(await queryRows(client, signal, query, input, {
            [PART_READ_HEADER]: "1",
          })),
        })),
      );
      const [now] = reads;
      if (now === undefined)
        throw new TableJoinError(
          withheld.length === 0 &&
            tableWaiting(inputs, filters, dataset).length > 0
            ? "A plan has no parts to show before a day is complete."
            : "No column of this table has a number you may see, so it has no parts to show.",
        );
      if (!tablePartsWhole(inputs, breakdown, key, reads)) return { cut: true };
      const type = now.types[by] ?? null;
      const masked = maskedNames(reads);
      const { parts, gaps } = tableRowParts(
        readable,
        breakdown,
        { dataset, key, rows: answer.rows },
        reads,
        {
          changes: changesOf(inputs, filters),
          factsOf: ({ name }) => ({
            tags: answer.tags?.[name] ?? [],
            format: formats[name] ?? null,
          }),
        },
      );
      if (gaps.size === 0) return { cut: false, parts, gaps, type, masked };
      // The rows may be from before a publish and the parts from after it, so
      // the rows are read again before a difference is said to a reader.
      const metrics = [
        ...new Set([...gaps.values()].flat().map(({ column }) => column)),
      ];
      const again = await queryRows(
        client,
        signal,
        {
          dataset,
          ...tableColumnsQuery(key, metrics, { anonymous, date, range }),
        },
        input,
      );
      if (tableRowsStand(answer, gaps, again.rows))
        return { cut: false, parts, gaps, type, masked };
      // A new version makes the page, and with it these parts, read again. The
      // anonymous demo is told no version: its rows follow at the next read.
      void client.invalidateQueries({ queryKey: cacheQuery.queryKey });
      return { cut: false, parts, gaps: new Map(), type, masked, moved: true };
    },
  });

/**
 * The columns whose values came masked, each with the heading the reader sees
 * it under: a declared column; the row label, under the first column's
 * heading (it is shown there); and the finer field of the open rows' parts,
 * under the words the parts are named by. A withheld column is no such name.
 */
export function maskedColumns<Column extends { name: string }>(
  names: readonly string[],
  of: {
    declared: readonly Column[];
    away: ReadonlySet<string>;
    label: string | undefined;
    by: string | undefined;
    headingOf: (column: Column, index: number) => string;
    partWords: string;
  },
): { name: string; heading: string }[] {
  return [...new Set(names)].flatMap((name) => {
    const index = of.declared.findIndex((each) => each.name === name);
    const column = of.declared[index];
    if (column !== undefined)
      return of.away.has(name)
        ? []
        : [{ name, heading: of.headingOf(column, index) }];
    const first = of.declared[0];
    if (name === of.label && first !== undefined)
      return of.away.has(first.name)
        ? []
        : [{ name, heading: of.headingOf(first, 0) }];
    return name === of.by ? [{ name, heading: of.partWords }] : [];
  });
}

/** The names of the fields whose values came masked, across answers. */
function maskedNames(
  answers: readonly {
    answer: { masked_fields?: readonly { field: string }[] };
    fields: readonly { alias: string; name: string }[];
  }[],
): string[] {
  return [
    ...new Set(
      answers.flatMap(({ answer, fields }) =>
        (answer.masked_fields ?? []).flatMap(
          ({ field }) =>
            fields.find(({ alias }) => alias === field)?.name ?? [],
        ),
      ),
    ),
  ];
}

/** The filters that find the rows behind one part's number, or null where they cannot be said exactly. */
export function partFilters(
  part: TableRow,
  by: string,
  type: string | null,
  parent: RowsFilter[] | null,
): RowsFilter[] | null {
  const filter =
    type === "datetime" || type === "json" ? null : groupFilter(by, part[by]);
  return parent === null || filter === null ? null : [...parent, filter];
}
