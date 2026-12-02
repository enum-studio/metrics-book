import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import { treeQuery } from "../../../api/catalog";
import {
  metricDefinition,
  pageRead,
  type PageMetricDescriptors,
} from "../../data";
import { rangeFilter, type PageFilters } from "../../filters";
import { inputsOf, scopedInput, type Parameter } from "../types";
import { readableAliases, segmentDimension } from "./aql";
import type { PageViewer } from "../../viewer";

type TableColumn = {
  name: string;
  kind: "dimension" | "metric" | "record";
  bar: boolean;
  dataset?: string;
  type?: string;
  show?: unknown;
};
export const columnsOf = (inputs: Readonly<Record<string, unknown>>) => {
  const columns: unknown[] = Array.isArray(inputs.columns)
    ? inputs.columns
    : [];
  return [inputs.rows, ...columns].flatMap((value: unknown): TableColumn[] => {
    if (typeof value === "string")
      return [{ name: value, kind: "dimension", bar: false }];
    const column = inputsOf(value);
    if (typeof column.metric === "string")
      return [
        {
          name: column.metric,
          kind: "metric",
          bar: column.bar === true,
          dataset:
            typeof column.dataset === "string" ? column.dataset : undefined,
        },
      ];
    if (typeof column.dimension === "string")
      return [{ name: column.dimension, kind: "dimension", bar: false }];
    if (typeof column.record === "string")
      return [
        {
          name: `record:${column.record}${column.show === "count" ? "_count" : ""}`,
          kind: "record",
          bar: false,
          type: column.record,
          show: column.show,
        },
      ];
    return [];
  });
};
export type TableRow = Readonly<Record<string, unknown>>;
/**
 * The public demo refuses any answer over 1 MiB, and a row-level table over a
 * year easily passes that, so an anonymous viewer reads this many rows and is
 * told the table is cut.
 */
export const ANONYMOUS_TABLE_ROWS = 2_000;
export const tableQuery = (
  inputs: Readonly<Record<string, unknown>>,
  filters: PageFilters,
  parameter: Parameter,
  recordKey?: string,
  viewer?: PageViewer,
  descriptors?: PageMetricDescriptors,
) =>
  queryOptions({
    queryKey: [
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
        const model = detail.models.find((entry) =>
          entry.fields.some(
            (field) => `${entry.name}.${field.name}` === inputs.rows,
          ),
        );
        if (
          !model &&
          !detail.dimensions.some((field) => field.name === inputs.rows)
        )
          continue;
        const qualify = (name: string) =>
          name.includes(".") || !model ? name : `${model.name}.${name}`;
        const entityRows =
          parameter !== null ||
          typeof inputs.link === "string" ||
          (Array.isArray(inputs.actions) && inputs.actions.length > 0) ||
          columns.some((column) => column.kind === "record");
        const primaryKey = entityRows
          ? model?.fields.find((field) => field.primary_key)?.name
          : undefined;
        const key = recordKey ?? qualify(primaryKey ?? String(inputs.rows));
        const segments = inputsOf(inputs.segments);
        const mine = viewer === "anonymous" ? undefined : segments.mine;
        const dimensions = [
          ...new Set([
            ...columns
              .filter((column) => column.kind === "dimension")
              .map((column) => column.name),
            key,
            ...Object.keys(segments).filter((name) => name !== "mine"),
            ...(typeof mine === "string" ? [mine] : []),
          ]),
        ];
        // The query's output names head the CSV download, so they read as words.
        const outputs = readableAliases([
          ...dimensions,
          ...metrics.map((column) => column.name),
        ]);
        const output = (index: number) => {
          const alias = outputs[index];
          if (alias === undefined)
            throw new Error(
              `The table has no output name for field ${String(index)}.`,
            );
          return alias;
        };
        const aliases = dimensions.map((name, index) => {
          const alias = output(index);
          const segment =
            Object.hasOwn(segments, name) || mine === name
              ? segmentDimension(qualify(name), alias)
              : undefined;
          return {
            name,
            alias,
            expr: segment?.reference ?? qualify(name),
            declaration: segment?.declaration,
          };
        });
        const measures = metrics.map((column, index) => ({
          name: column.name,
          alias: output(dimensions.length + index),
          expr: column.name,
        }));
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
        const date = definitions[0]?.values?.date ?? null;
        const anonymous = viewer === "anonymous";
        // A cut table keeps the highest keys first, with every other
        // dimension breaking ties, so each visit keeps the same rows.
        const keyAlias = aliases.find((field) => field.name === key)?.alias;
        const order =
          anonymous && keyAlias !== undefined
            ? ` sorts { ${[
                `${keyAlias} desc`,
                ...aliases
                  .filter((field) => field.alias !== keyAlias)
                  .map((field) => `${field.alias} asc`),
              ].join(", ")} }`
            : "";
        const aql = [
          ...aliases.flatMap((field) =>
            field.declaration === undefined ? [] : [field.declaration],
          ),
          `explore { dimensions { ${aliases.map((field) => `${field.alias}: ${field.expr}`).join(", ")} } ${measures.length ? `measures { ${measures.map((field) => `${field.alias}: ${field.expr}`).join(", ")} }` : ""} ${date === null ? "" : `filters { ${rangeFilter(date, filters.range)} }`}${order} }`,
        ].join("\n");
        // The query and its pages are one page read. Nothing inside may call
        // pageRead again: nested reads could fill the allowance and stall.
        const { answer, rows, rawRows } = await pageRead(
          client,
          signal,
          async () => {
            const answer = await read(
              api.POST("/api/v1/query", {
                signal,
                body: {
                  dataset,
                  aql,
                  // One row past the cap tells a cut table from one that fits.
                  limit: anonymous ? ANONYMOUS_TABLE_ROWS + 1 : 50_000,
                  page_size: 1000,
                  input: scopedInput(filters.input, parameter),
                },
              }),
            );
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
          },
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
