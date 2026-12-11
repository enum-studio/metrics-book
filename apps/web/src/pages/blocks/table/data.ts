import {
  QueryObserver,
  queryOptions,
  type QueryClient,
} from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import { treeQuery } from "../../../api/catalog";
import {
  metricDefinition,
  pageRead,
  type PageMetricDescriptors,
} from "../../data";
import {
  ANONYMOUS_TABLE_ROWS,
  columnsOf,
  partNames,
  readPlansTable,
  tableDataset,
  passOverHidden,
  tableDatasetOrder,
  tableQuery as tableAql,
  type TableSchema,
} from "@metrics-book/charts/page-queries";
import type { PageFilters } from "../../filters";
import { scopedInput, type Parameter } from "../types";
import type { PageViewer } from "../../viewer";
import {
  pagePart,
  readKeyed,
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

export const tableQuery = (
  inputs: Readonly<Record<string, unknown>>,
  filters: PageFilters,
  parameter: Parameter,
  recordKey?: string,
  viewer?: PageViewer,
  descriptors?: PageMetricDescriptors,
  /** The page read's `table` part, which answers the first page when the read planned this query. */
  source?: PartSource,
) =>
  queryOptions({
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
        descriptors,
      ],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const columns = columnsOf(inputs);
      const metrics = columns.filter((column) => column.kind === "metric");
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
        const anonymous = viewer === "anonymous";
        const options = {
          entity: parameter !== null,
          recordKey,
          anonymous,
          range: filters.range,
        };
        if (tableAql(inputs, detail, { ...options, date: null }) === null)
          continue;
        const definitions = await Promise.all(
          metrics.map(
            async (column) =>
              descriptors?.[`${dataset}.${column.name}`] ??
              (await metricDefinition(
                client,
                { metric: column.name, dataset },
                viewer,
              )),
          ),
        );
        const formats = Object.fromEntries(
          metrics.map((column, index) => [
            column.name,
            definitions[index]?.format ?? null,
          ]),
        );
        const built = tableAql(inputs, detail, {
          ...options,
          date: definitions[0]?.values?.date ?? null,
        });
        if (built === null) continue;
        const { aql, key, aliases, measures, limit, page_size } = built;
        /** Every row of the answer: its first page, then each next one. */
        const collect = async (answer: QueryAnswer) => {
          const rows: TableRow[] = [];
          const rawRows: (typeof answer.result.records)[number][] = [];
          const add = (result: typeof answer.result) => {
            rawRows.push(...result.records);
            for (const row of result.records)
              rows.push(
                Object.fromEntries(
                  [...aliases, ...measures].map((field) => [
                    field.name,
                    row[result.fields.indexOf(field.alias)],
                  ]),
                ),
              );
          };
          add(answer.result);
          let cursor = answer.next_cursor;
          while (cursor !== null) {
            const next = await read(
              api.GET("/api/v1/query-results/{id}", {
                signal,
                params: {
                  path: { id: answer.result_id },
                  query: { cursor, page_size: 1000 },
                },
              }),
            );
            add(next.result);
            cursor = next.next_cursor;
          }
          return { answer, rows, rawRows };
        };
        // The page read plans the table's query without a record key: a
        // record key that changes the query is read here, and the read,
        // deciding by the same rule, plans nothing for it.
        const planned =
          source !== undefined &&
          readPlansTable(inputs, detail, {
            ...options,
            date: definitions[0]?.values?.date ?? null,
          });
        const { answer, rows, rawRows } = planned
          ? await pagePart(client, source, partNames.table, signal).then(
              (first) =>
                first.next_cursor === null
                  ? collect(first)
                  : pageRead(client, signal, () => collect(first)),
            )
          : // The query and its pages are one page read. Nothing inside may
            // call pageRead again: nested reads could fill the allowance and stall.
            await pageRead(client, signal, async () =>
              collect(
                await read(
                  api.POST("/api/v1/query", {
                    signal,
                    body: {
                      dataset,
                      aql,
                      // One row past the cap tells a cut table from one that fits.
                      limit,
                      page_size,
                      input: scopedInput(filters.input, parameter),
                    },
                  }),
                ),
              ),
            );
        const capped = anonymous && rows.length > ANONYMOUS_TABLE_ROWS;
        if (capped) {
          rows.length = ANONYMOUS_TABLE_ROWS;
          rawRows.length = ANONYMOUS_TABLE_ROWS;
        }
        const types = Object.fromEntries(
          [...aliases, ...measures].map((field) => [
            field.name,
            answer.columns.find((column) => column.name === field.alias)
              ?.semantic_type ?? null,
          ]),
        );
        return {
          rows,
          capped,
          data: { columns: answer.columns, rows: rawRows },
          key,
          formats,
          types,
          csv: `/api/v1/query-results/${encodeURIComponent(answer.result_id)}.csv`,
        };
      }
      throw new Error(
        named === undefined
          ? "The table's row dimension is not in an available dataset."
          : `The table's dataset ${named} does not hold its row dimension.`,
      );
    },
  });
