import { queryOptions } from "@tanstack/react-query";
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
  tableQuery as tableAql,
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
      const first = metrics[0];
      const names = first?.dataset
        ? [first.dataset]
        : (await client.query(treeQuery)).datasets.map(
            (dataset) => dataset.name,
          );
      for (const dataset of names) {
        const detail = await read(
          api.GET("/api/v1/datasets/{name}", {
            params: { path: { name: dataset } },
            signal,
          }),
        );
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
        return {
          rows,
          capped,
          data: { columns: answer.columns, rows: rawRows },
          key,
          formats,
          csv: `/api/v1/query-results/${encodeURIComponent(answer.result_id)}.csv`,
        };
      }
      throw new Error(
        "The table's row dimension is not in an available dataset.",
      );
    },
  });
