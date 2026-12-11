import { pageCsv } from "../../page-csv";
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
  type TableLayout,
} from "@metrics-book/charts/page-queries";
import type { PageFilters } from "../../filters";
import { scopedInput, type Parameter } from "../types";
import type { PageViewer } from "../../viewer";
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

/** Every row of the answer: its first page, then each next one. */
async function collectTable(
  signal: AbortSignal,
  anonymous: boolean,
  answer: QueryAnswer,
  layout: TableLayout,
  formats: Record<string, string | null>,
  source?: PartSource,
) {
  const rows: TableRow[] = [];
  const rawRows: (typeof answer.result.records)[number][] = [];
  const add = (result: typeof answer.result) => {
    rawRows.push(...result.records);
    const positions = layout.fields.map(({ name, alias }) => ({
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
  const capped = anonymous && rows.length > ANONYMOUS_TABLE_ROWS;
  if (capped) {
    rows.length = ANONYMOUS_TABLE_ROWS;
    rawRows.length = ANONYMOUS_TABLE_ROWS;
  }
  const types = Object.fromEntries(
    layout.fields.map((field) => [
      field.name,
      answer.columns.find((column) => column.name === field.alias)
        ?.semantic_type ?? null,
    ]),
  );
  return {
    rows,
    capped,
    data: { columns: answer.columns, rows: rawRows },
    key: layout.key,
    formats,
    types,
    csv: pageCsv(answer, source, partNames.table),
  };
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
  queryOptions<Awaited<ReturnType<typeof collectTable>>>({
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
      const anonymous = viewer === "anonymous";
      const definitionsFor = (dataset: string) =>
        Promise.all(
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
      const formatsOf = (defs: readonly { format?: string | null }[]) =>
        Object.fromEntries(
          metrics.map((column, index) => [
            column.name,
            defs[index]?.format ?? null,
          ]),
        );
      const collect = (
        first: QueryAnswer,
        layout: TableLayout,
        formats: Record<string, string | null>,
      ) => collectTable(signal, anonymous, first, layout, formats, source);
      // A planned table's layout comes with its answer, so its dataset's
      // schema is read only for a table the read left to read its own.
      if (source !== undefined) {
        const first =
          recordKey === undefined
            ? await pagePart(client, source, partNames.table, signal)
            : await plannedTable(client, source, signal);
        if (first?.table_layout !== undefined) {
          const layout = first.table_layout;
          const formats = formatsOf(await definitionsFor(layout.dataset));
          return first.next_cursor === null
            ? collect(first, layout, formats)
            : pageRead(client, signal, () => collect(first, layout, formats));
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
        const formats = formatsOf(definitions);
        const built = tableAql(inputs, detail, {
          ...options,
          date: definitions[0]?.values?.date ?? null,
        });
        if (built === null) continue;
        const { aql, key, aliases, measures, limit, page_size } = built;
        // The page read plans the table's query without a record key: a
        // record key that changes the query is read here, and the read,
        // deciding by the same rule, plans nothing for it.
        const planned =
          source !== undefined &&
          readPlansTable(inputs, detail, {
            ...options,
            date: definitions[0]?.values?.date ?? null,
          });
        const layout = { dataset, key, fields: [...aliases, ...measures] };
        return planned
          ? await pagePart(client, source, partNames.table, signal).then(
              (first) =>
                first.next_cursor === null
                  ? collect(first, layout, formats)
                  : pageRead(client, signal, () =>
                      collect(first, layout, formats),
                    ),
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
                layout,
                formats,
              ),
            );
      }
      throw new Error(
        named === undefined
          ? "The table's row dimension is not in an available dataset."
          : `The table's dataset ${named} does not hold its row dimension.`,
      );
    },
  });
