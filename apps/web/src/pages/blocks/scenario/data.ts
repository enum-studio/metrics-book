import { queryOptions } from "@tanstack/react-query";
import {
  partNames,
  scenarioQuery as scenarioAql,
  scenarioRowCap,
  scenarioRows,
} from "@metrics-book/charts/page-queries";
import {
  evaluateScenario,
  numberOf,
  scenarioInputs,
  scenarioModel,
  type ScenarioModel,
  type SeriesRow,
  type Value,
} from "@metrics-book/charts/scenario";
import { api, read } from "../../../api/client";
import {
  metricDefinition,
  metricValueData,
  pageRead,
  valueData,
} from "../../data";
import {
  pagePart,
  readKeyed,
  type BlockRead,
  type QueryAnswer,
} from "../../page-read";
import { scopedInput, type BlockProps } from "../types";

/** A scenario block's governed inputs: its series and its metric defaults, read once. */
export type ScenarioData = {
  model: ScenarioModel;
  /** The series' rows; empty when the range holds more than the cap. */
  rows: SeriesRow[];
  /** Each metric default's value over the page range, by input name. */
  defaults: Map<string, Value>;
  /** The most rows this reader works out: `series.max_rows`, or fewer for an anonymous reader. */
  rowCap: number;
  /** The range holds more rows than `rowCap`, so nothing is worked out. */
  overCap: boolean;
};

/**
 * The series and metric defaults through the query service, or through the
 * page read's `scenario` and `scenario_input:<name>` parts when `source` names
 * the block. The model is checked first: a formula that cannot work, or a
 * block that may take more steps than it allows, fails before any query. An
 * anonymous reader's series stops at a table's anonymous rows, as the page
 * read plans it.
 */
export const scenarioDataQuery = (
  props: Pick<BlockProps, "inputs" | "filters" | "parameter">,
  source: BlockRead | undefined,
  anonymous: boolean,
) =>
  queryOptions({
    ...readKeyed(
      [
        "pages",
        "scenario",
        props.inputs,
        props.filters.range,
        props.filters.input,
        props.parameter,
        anonymous,
      ],
      source === undefined
        ? undefined
        : { ...source, name: partNames.scenario },
    ),
    retry: false,
    queryFn: async ({ client, signal }): Promise<ScenarioData> => {
      const model = scenarioModel(props.inputs);
      const { series } = model;
      const first = series.metrics[0];
      if (series.dataset === null || first === undefined)
        throw new Error(
          "The scenario series names no dataset: build the page with mb build.",
        );
      const dataset = series.dataset;
      const input = scopedInput(props.filters.input, props.parameter);
      const names = series.metrics.map((each) => each.metric);
      const defaults = new Map<string, Value>();
      const reads = model.inputs.map(async (entry) => {
        if (typeof entry.default === "number") return;
        const { metric, dataset: owner } = entry.default.metric;
        if (owner === undefined) return;
        const ref = { metric, dataset: owner };
        const date = (await metricDefinition(client, ref)).values?.date ?? null;
        const answer =
          source === undefined
            ? await metricValueData(
                client,
                signal,
                ref,
                props.filters.range,
                input,
                date,
              )
            : valueData(
                date === null
                  ? null
                  : await pagePart(
                      client,
                      source,
                      partNames.period(
                        partNames.scenarioInput(entry.name),
                        "current",
                      ),
                      signal,
                    ),
              );
        defaults.set(entry.name, answer.value);
      });
      const date =
        (await metricDefinition(client, { dataset, metric: first.metric }))
          .values?.date ?? null;
      const built = scenarioAql(
        { by: series.by, metrics: names, maxRows: series.maxRows },
        date,
        props.filters.range,
        { anonymous },
      );
      const rowCap = scenarioRowCap(series.maxRows, anonymous);
      /** Every record of the answer: its first page, then each next one. */
      const collect = async (answer: QueryAnswer) => {
        const records = [...answer.result.records];
        if (answer.total_rows > rowCap) return { answer, records };
        for (let cursor = answer.next_cursor; cursor !== null;) {
          const next = await read(
            api.GET("/api/v1/query-results/{id}", {
              signal,
              params: {
                path: { id: answer.result_id },
                query: { cursor, page_size: 1000 },
              },
            }),
          );
          records.push(...next.result.records);
          cursor = next.next_cursor;
        }
        return { answer, records };
      };
      const [{ answer, records }] = await Promise.all([
        source === undefined
          ? pageRead(client, signal, async () =>
              collect(
                await read(
                  api.POST("/api/v1/query", {
                    signal,
                    body: { dataset, ...built, input },
                  }),
                ),
              ),
            )
          : pagePart(client, source, partNames.scenario, signal).then(
              (first) =>
                first.next_cursor === null
                  ? collect(first)
                  : pageRead(client, signal, () => collect(first)),
            ),
        ...reads,
      ]);
      const overCap = answer.total_rows > rowCap;
      return {
        model,
        rows: overCap
          ? []
          : scenarioRows({ fields: answer.result.fields, records }, names).map(
              (row) => ({
                by: row.by,
                values: new Map(
                  names.map((name, index) => [
                    name,
                    numberOf(row.cells[index]),
                  ]),
                ),
              }),
            ),
        defaults,
        rowCap,
        overCap,
      };
    },
  });

/**
 * What a script that draws a scenario receives: the series, the defaults and
 * each scenario worked out at them, as plain data.
 */
export function scenarioDrawing(data: ScenarioData) {
  return {
    by: data.model.series.by,
    rows: data.rows.map((row) => ({
      by: row.by,
      ...Object.fromEntries(row.values),
    })),
    row_cap: data.rowCap,
    over_cap: data.overCap,
    inputs: data.model.inputs.map((entry) => ({
      name: entry.name,
      label: entry.label,
      format: entry.format,
    })),
    scenarios: data.model.scenarios.map((scenario) => {
      const values = scenarioInputs(data.model, scenario, data.defaults);
      const result = evaluateScenario(data.model, data.rows, values);
      return {
        name: scenario.name,
        label: scenario.label,
        inputs: Object.fromEntries(values),
        outputs: Object.fromEntries(result.outputs),
      };
    }),
    outputs: data.model.outputs.map((output) => ({
      name: output.name,
      label: output.label,
      format: output.format,
      formula: output.formula,
    })),
  };
}
