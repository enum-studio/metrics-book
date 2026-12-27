import {
  statementColumnsAql,
  statementCompares,
  statementGrain,
  statementGroups,
  statementWithheld,
  statementLines,
  statementParts,
  statementSteps,
  type StatementGrain,
  type StatementGroup,
  type StatementLine,
} from "@metrics-book/charts/profit-and-loss";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import {
  metricDefinition,
  metricScalars,
  numberCell,
  pageRead,
  valueData,
  type MetricRef,
  type PageMetricDescriptors,
} from "../../data";
import type { PageFilters, Range } from "../../filters";
import {
  pagePart,
  partWithheld,
  type PageReadSnapshot,
  readKeyed,
  type BlockRead,
  type QueryAnswer,
} from "../../page-read";
import type { PageViewer } from "../../viewer";
import { tileDefinition } from "../data";
import { scopedInput, type Parameter } from "../types";

/** What the statement draws for one line, before any value is signed. */
export type LineView = StatementLine & {
  name: string;
  /** The metric's full name, when the line stands under another. */
  about?: string;
  format: string | null;
  /** A rate whose metric declares that lower is better, such as a cost rate. */
  lowerIsBetter: boolean;
};

/** A statement's raw answers: each line's total, comparison and value in each grain step. */
export type StatementData = {
  lines: LineView[];
  grain: StatementGrain;
  steps: string[];
  /** By line index; null where the line has no metric or no value. */
  current: (number | null)[];
  comparison: (number | null)[] | null;
  /** The totals over the period's complete days, which a change sets against `comparison`; null where `current` is over those. */
  whole?: (number | null)[] | null;
  /** By line index, then by step. */
  cells: (number | null)[][];
  /** The lines withheld from this reader, and the groups that would sum one. */
  withheld: number[];
};

const scalarPart = (
  client: QueryClient,
  source: BlockRead,
  signal: AbortSignal,
  index: number,
  period: "current" | "comparison" | "whole",
) =>
  pagePart(client, source, statementParts.total(index, period), signal).then(
    (answer) => valueData(answer).value,
  );

/** One group's totals over a range through the query service, one query for the group. */
async function groupTotals(
  client: QueryClient,
  signal: AbortSignal,
  group: StatementGroup,
  lines: readonly StatementLine[],
  range: Range,
  input: PageFilters["input"],
): Promise<(number | null)[]> {
  const metrics = group.lines.map((index) => lines[index]?.ref?.metric ?? "");
  const values = await metricScalars(
    client,
    signal,
    group.dataset,
    metrics,
    group.date,
    range,
    input,
  );
  if (values === null)
    throw new Error(
      `The totals of ${group.dataset} came back in a shape the statement cannot read.`,
    );
  return values;
}

/** A group's columns answer, read by grain step and line. */
function columnCells(
  answer: QueryAnswer,
  group: StatementGroup,
): Map<string, (number | null)[]> {
  const bucket = answer.result.fields.indexOf("bucket");
  const columns = group.lines.map((_, at) =>
    answer.result.fields.indexOf(`value_${String(at)}`),
  );
  const byStep = new Map<string, (number | null)[]>();
  for (const row of answer.result.records) {
    const at = row[bucket];
    if (typeof at !== "string") continue;
    const step = at.slice(0, 10);
    byStep.set(
      step,
      columns.map((column) => (column < 0 ? null : numberCell(row[column]))),
    );
  }
  return byStep;
}

/**
 * A statement's values: each line's total over the period and its
 * comparison, and its value in each grain step. From the page read's parts
 * when the page has one, else through the query service, one query per
 * group and period.
 */
export const statementQuery = (
  inputs: Readonly<Record<string, unknown>>,
  filters: PageFilters,
  parameter: Parameter,
  descriptors: PageMetricDescriptors | undefined,
  viewer: PageViewer | undefined,
  source: BlockRead | undefined,
) =>
  queryOptions({
    ...readKeyed(
      [
        "pages",
        "profit_and_loss",
        inputs.lines,
        inputs.grain,
        inputs.compare,
        filters.range,
        filters.comparison,
        filters.whole,
        filters.input,
        parameter,
        viewer,
      ],
      source === undefined ? undefined : { ...source, name: "profit_and_loss" },
    ),
    retry: false,
    queryFn: async ({ client, signal }): Promise<StatementData> => {
      const input = scopedInput(filters.input, parameter);
      const lines = statementLines(inputs);
      const grain = statementGrain(inputs);
      const compares = statementCompares(inputs) && filters.comparison !== null;
      const definitions = await Promise.all(
        lines.map(async (line) => {
          if (line.ref === null) return null;
          const ref: MetricRef = line.ref;
          return (
            descriptors?.[`${ref.dataset}.${ref.metric}`] ??
            (await metricDefinition(client, ref, viewer))
          );
        }),
      );
      const views: LineView[] = lines.map((line) => {
        const definition = definitions[line.index];
        const display =
          definition === null || definition === undefined || line.ref === null
            ? null
            : tileDefinition(definition, line.ref);
        return {
          ...line,
          name: line.label ?? display?.label ?? line.ref?.metric ?? "",
          ...(line.label !== null &&
            display !== null && { about: display.label }),
          format: display?.format ?? null,
          lowerIsBetter: display?.direction === "lower",
        };
      });
      // The read leaves a withheld line out of its group's columns, which are
      // named by place, so the groups here must leave out the same lines. Each
      // line's total lands before its columns are read.
      const refused = new Set<number>();
      const isWithheld = (index: number) =>
        source !== undefined &&
        partWithheld(
          client.getQueryData<PageReadSnapshot>(source.read.key),
          source,
          statementParts.total(index, "current"),
        );
      if (source !== undefined)
        await Promise.all(
          lines.map(async ({ index, ref }) => {
            if (ref === null) return;
            if ((definitions[index]?.values?.date ?? null) === null) return;
            const part = statementParts.total(index, "current");
            try {
              await pagePart(client, source, part, signal);
            } catch (error) {
              if (!isWithheld(index)) throw error;
              refused.add(index);
            }
          }),
        );
      // A line without a date has no part to wait for. Its refusal came before
      // the answers just read, and its group must not show the rest as its sum.
      for (const { index, ref } of lines)
        if (ref !== null && isWithheld(index)) refused.add(index);
      const withheld = [...statementWithheld(lines, refused)];
      const dates = definitions.map((each, index) =>
        refused.has(index) ? null : (each?.values?.date ?? null),
      );
      const groups = statementGroups(lines, (index) => dates[index] ?? null);
      const empty = () => lines.map((): number | null => null);

      const totals = async (
        period: "current" | "comparison" | "whole",
        range: Range,
      ) => {
        const found = empty();
        // Beside a plan no day may be complete yet: a count of no days reads 0.
        if (range.end < range.start) return found;
        await Promise.all(
          groups.map(async (group) => {
            const values =
              source === undefined
                ? await groupTotals(client, signal, group, lines, range, input)
                : await Promise.all(
                    group.lines.map((index) =>
                      scalarPart(client, source, signal, index, period),
                    ),
                  );
            for (const [at, index] of group.lines.entries())
              found[index] = values[at] ?? null;
          }),
        );
        return found;
      };
      const columns = async () => {
        const byGroup = await Promise.all(
          groups.map(async (group) => {
            const answer =
              source === undefined
                ? await pageRead(client, signal, () =>
                    read(
                      api.POST("/api/v1/query", {
                        signal,
                        body: {
                          dataset: group.dataset,
                          aql: statementColumnsAql(
                            group.lines.map(
                              (index) => lines[index]?.ref?.metric ?? "",
                            ),
                            group.date,
                            filters.range,
                            grain,
                          ),
                          limit: 1000,
                          page_size: 1000,
                          input,
                        },
                      }),
                    ),
                  )
                : await pagePart(
                    client,
                    source,
                    statementParts.columns(group.index),
                    signal,
                  );
            return { group, byStep: columnCells(answer, group) };
          }),
        );
        // A month always shows, empty or not; weeks follow what the query
        // answered, as the warehouse decides where a week starts.
        const steps =
          grain === "month"
            ? statementSteps(filters.range, grain)
            : [
                ...new Set(byGroup.flatMap(({ byStep }) => [...byStep.keys()])),
              ].sort();
        const cells = lines.map(() => steps.map((): number | null => null));
        for (const { group, byStep } of byGroup)
          for (const [at, index] of group.lines.entries())
            for (const [column, step] of steps.entries()) {
              const row = cells[index];
              if (row !== undefined)
                row[column] = byStep.get(step)?.[at] ?? null;
            }
        return { steps, cells };
      };

      const [current, comparison, whole, { steps, cells }] = await Promise.all([
        totals("current", filters.range),
        compares && filters.comparison !== null
          ? totals("comparison", filters.comparison)
          : null,
        compares && filters.whole !== undefined
          ? totals("whole", filters.whole)
          : null,
        columns(),
      ]);
      return {
        lines: views,
        grain,
        steps,
        current,
        comparison,
        whole,
        cells,
        withheld,
      };
    },
  });
