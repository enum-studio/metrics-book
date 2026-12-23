import {
  partNames,
  pivotMetricPlanned,
  pivotOf,
  pivotParts,
} from "@metrics-book/charts/page-queries";
import { queryOptions } from "@tanstack/react-query";
import { reportDataset } from "../../../reports/data";
import { datasetQuery } from "../../../catalog/dataset/queries";
import { alertsData } from "../alerts";
import { tileData } from "../kpi-tiles";
import { noticeData } from "../notice";
import { trendData, trendNotesQuery } from "../trend";
import { scriptWithheld } from "../drawn-marks";
import type { PageCsv } from "../../page-csv";
import type { PageViewer } from "../../viewer";
import type { MetricRef, PageMetricDescriptors } from "../../data";
import { mapQuery } from "../map/data";
import {
  forScript,
  historyQuery,
  recordsQuery,
  scriptName,
} from "../records/data";
import { treeQuery } from "../../../api/catalog";
import { metricQuery, type Metric } from "../../../catalog/metric/queries";
import {
  isTemplateLibraryId,
  qualifiedMetricName,
} from "../../../catalog/metric/identity";
import { ownersQuery, type Owners } from "../../../catalog/metric/ownership";
import { accountQueryReference } from "../../../api/account-reference";
import { statementQuery } from "../statement/data";
import { pivotPartQuery } from "../pivot/data";
import { statementQuery as profitAndLossQuery } from "../profit-and-loss/data";
import { trendAnnotations } from "../data";
import {
  noteDays,
  trendComparisonName,
  trendGrain,
  trendRanges,
} from "../../filters";
import type { PreviewViewer } from "../../preview-context";
import {
  partSource,
  queryPart,
  readKeyed,
  type BlockRead,
} from "../../page-read";
import { metricRef, metricRefs, type BlockProps } from "../types";

// A script can receive a CSV URL or a map with no CSV. Inline download
// state belongs to the host, including when an older answer is still cached.
function scriptResult<T extends { csv: PageCsv | null }>(result: T): T {
  if (result.csv !== null && typeof result.csv !== "string")
    throw new Error("Refresh the page to load this drawing’s CSV result.");
  return result;
}

/**
 * A metric as a script in a frame is given it: the reader's page may show an
 * address where a person has one for a name, and a script is handed none.
 */
function scriptMetric(metric: Metric) {
  const { technical_owner: owner, annotations, ...rest } = metric;
  return {
    ...rest,
    ...(!owner?.includes("@") && owner !== undefined
      ? { technical_owner: owner }
      : {}),
    ...(annotations && {
      annotations: annotations.map((each) => ({
        ...each,
        author_name: scriptName(each.author_name),
      })),
    }),
  };
}

/** The metric's owner for a script: a name and a title, never the address. */
function scriptOwners(owners: Owners) {
  const { owner } = owners;
  return {
    ...owners,
    owner: owner && { name: scriptName(owner.name), title: owner.title },
  };
}

function requireViewer(viewer: PageViewer | null) {
  if (viewer === null) throw new Error("Custom metric data needs a viewer");
}

function metricScope(
  viewer: PageViewer | null,
  ref: MetricRef,
  descriptors?: PageMetricDescriptors,
) {
  if (viewer === null) throw new Error("Custom metric data needs a viewer");
  return {
    viewer,
    metric: descriptors?.[`${ref.dataset}.${ref.metric}`],
  };
}

export const customDataQuery = (
  props: BlockProps,
  previewIdentity?: PreviewViewer,
  viewer: PageViewer | null = null,
  descriptors?: PageMetricDescriptors,
  /** The block's place in the page read, whose parts a built-in block's data comes from. */
  read?: BlockRead,
) =>
  queryOptions({
    ...readKeyed(
      [
        "pages",
        "custom-data",
        props.inputs,
        props.filters,
        props.parameter,
        props.recordTypes,
        props.areas,
        props.hasNaming,
        previewIdentity,
        descriptors,
        viewer,
      ],
      partSource(read, "custom"),
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const { inputs } = props;
      if (inputs.block === "custom") {
        if (!Array.isArray(inputs.datasets))
          throw new Error("Custom block datasets missing");
        const names = inputs.datasets.filter(
          (name): name is string => typeof name === "string",
        );
        const definitions = await Promise.all(
          names.map(async (name) => {
            const dataset = await client.query(datasetQuery(name));
            if (dataset.truncated)
              throw new Error(
                "The custom block dataset catalog is incomplete; narrow its dataset before drawing.",
              );
            // Its script sets its own days (`period: false`).
            if (inputs.period === false)
              return { name, dataset: reportDataset(dataset), conditions: [] };
            // Older catalogs, or a dataset whose dates cannot safely be summarized,
            // resolve the dates through the caller's individual metric reads.
            const dates = dataset.period_dimensions ?? [
              ...new Set(
                (
                  await Promise.all(
                    dataset.metrics.map((metric) =>
                      client.query(metricQuery(name, metric.name)),
                    ),
                  )
                ).flatMap((metric) =>
                  metric.values?.date ? [metric.values.date] : [],
                ),
              ),
            ];
            if (dates.length > 1)
              throw new Error(
                "The custom block dataset has conflicting period dimensions; declare one date dimension for its metrics.",
              );
            const date = dates[0];
            const ranges = [
              props.filters.range,
              ...(props.filters.comparison === null
                ? []
                : [props.filters.comparison]),
            ];
            return {
              name,
              dataset: reportDataset(dataset),
              conditions:
                date === undefined
                  ? []
                  : [
                      {
                        expr: ranges
                          .map(
                            (range) =>
                              `(${date} >= @${range.start} and ${date} <= @${range.end})`,
                          )
                          .join(" or "),
                      },
                    ],
            };
          }),
        );
        return {
          data: [],
          datasets: Object.fromEntries(
            definitions.map((entry) => [entry.name, entry.dataset]),
          ),
          dateConditions: Object.fromEntries(
            definitions.map((entry) => [entry.name, entry.conditions]),
          ),
        };
      }
      switch (inputs.block) {
        case "statement":
          return {
            datasets: {},
            data: await queryPart(
              client,
              statementQuery(props, partSource(read, partNames.statement)),
              read,
              signal,
            ),
          };
        case "prose":
        case "areas":
        case "metrics":
        case "naming":
        case "glossary":
        case "metric_list":
          return {
            datasets: {},
            data: {
              tree: await client.query(treeQuery),
              areas: props.areas ?? [],
              hasNaming: props.hasNaming === true,
              text: inputs.text,
            },
          };
        case "equation":
        case "metric_card": {
          const ref = metricRef(inputs.metric);
          if (ref === undefined)
            throw new Error("Metric documentation reference missing");
          const [metric, tree] = await Promise.all([
            client.query(metricQuery(ref.dataset, ref.metric)),
            client.query(treeQuery),
          ]);
          if (inputs.block === "equation")
            return {
              datasets: {},
              data: { metric: scriptMetric(metric), tree },
            };
          const kind = isTemplateLibraryId(ref.dataset)
            ? null
            : (previewIdentity ??
              (await client.query(accountQueryReference)).kind);
          const owners =
            kind === "person"
              ? await client.query(
                  ownersQuery(qualifiedMetricName(ref.dataset, ref.metric)),
                )
              : null;
          return {
            datasets: {},
            data: {
              metric: scriptMetric(metric),
              tree,
              owners: owners && scriptOwners(owners),
            },
          };
        }
        case "records": {
          if (typeof inputs.type !== "string")
            throw new Error("Record type missing");
          if (
            props.parameter === null ||
            viewer === null ||
            viewer === "anonymous"
          )
            return { datasets: {}, data: { records: [], history: {} } };
          const result = await client.query(
            recordsQuery(inputs.type, [props.parameter.value], viewer),
          );
          const type = inputs.type;
          const history =
            inputs.history === true
              ? Object.fromEntries(
                  await Promise.all(
                    result.records.map(
                      async (record) =>
                        [
                          record.id,
                          forScript(
                            await client.query(
                              historyQuery(type, record.id, viewer),
                            ),
                          ),
                        ] as const,
                    ),
                  ),
                )
              : {};
          return { datasets: {}, data: { ...forScript(result), history } };
        }
        case "kpi_tiles": {
          requireViewer(viewer);
          return {
            datasets: {},
            data: await Promise.all(
              metricRefs(inputs.metrics).map((ref, index) =>
                queryPart(
                  client,
                  tileData(
                    ref,
                    props,
                    metricScope(viewer, ref, descriptors),
                    partSource(read, partNames.tile(index)),
                  ),
                  read,
                  signal,
                ),
              ),
            ),
          };
        }
        case "trend": {
          requireViewer(viewer);
          const ranges = trendRanges(inputs, props.filters);
          // A trend by month compares a year earlier whatever the page's
          // comparison, so a script cannot tell from `filters`: it is told.
          const drawnOver = {
            grain: ranges.grain,
            range: ranges.range,
            comparison:
              inputs.compare === false || ranges.comparison === null
                ? null
                : {
                    ...ranges.comparison,
                    name: trendComparisonName(
                      ranges.grain,
                      props.filters.compare,
                      trendGrain(inputs, props.filters),
                    ),
                  },
          };
          return {
            datasets: {},
            data: await Promise.all(
              metricRefs(inputs.metrics).map(async (ref, index) => {
                const answer = await queryPart(
                  client,
                  trendData(
                    ref,
                    props,
                    ranges,
                    metricScope(viewer, ref, descriptors),
                    partSource(read, partNames.trend(index)),
                  ),
                  read,
                  signal,
                );
                const trend = { ...answer, ...drawnOver };
                if (
                  viewer === null ||
                  viewer === "anonymous" ||
                  !trendAnnotations(ref, inputs)
                )
                  return trend;
                return {
                  ...trend,
                  // A script reads the note as it was always given: who wrote it and what else it holds stay with the page.
                  annotations: (
                    await client.query(
                      trendNotesQuery(
                        ref,
                        props.filters,
                        props.parameter,
                        viewer,
                        // The days the export pins for this trend's notes.
                        noteDays(inputs, props.filters, ranges),
                      ),
                    )
                  ).map(({ id, date, to, narrow, text }) => ({
                    id,
                    date,
                    to,
                    narrow,
                    text,
                  })),
                };
              }),
            ),
          };
        }
        case "map": {
          // A script gets the first metric's points, and the comparison's
          // when the map compares, then those of the period's complete days
          // where a change is of these: what the page read plans for the map.
          const ref = metricRefs(inputs.metrics)[0];
          if (ref === undefined) throw new Error("Map metric missing");
          const periods =
            inputs.compare === true && props.filters.comparison !== null
              ? ([
                  "current",
                  "comparison",
                  ...(props.filters.whole === undefined
                    ? []
                    : (["whole"] as const)),
                ] as const)
              : (["current"] as const);
          return {
            datasets: {},
            data: await Promise.all(
              periods.map((period) =>
                queryPart(
                  client,
                  mapQuery(
                    ref,
                    inputs,
                    props.filters,
                    props.parameter,
                    period,
                    metricScope(viewer, ref, descriptors),
                    partSource(read, partNames.map(0)),
                    viewer === "anonymous",
                  ),
                  read,
                  signal,
                ).then(scriptResult),
              ),
            ),
          };
        }
        case "notice": {
          const ref = metricRef(inputs.metric);
          if (ref === undefined) throw new Error("Notice metric missing");
          return {
            datasets: {},
            data: [
              await queryPart(
                client,
                noticeData(
                  ref,
                  props,
                  metricScope(viewer, ref, descriptors),
                  partSource(read, partNames.notice),
                ),
                read,
                signal,
              ),
            ],
          };
        }
        case "alerts": {
          const rules =
            typeof inputs.rules === "string"
              ? [inputs.rules]
              : Array.isArray(inputs.rules)
                ? inputs.rules.filter(
                    (rule): rule is string => typeof rule === "string",
                  )
                : [];
          if (viewer === null || viewer === "anonymous")
            return { datasets: {}, data: { alerts: [] } };
          return {
            datasets: {},
            data: await client.query(alertsData(rules, viewer)),
          };
        }
        case "pivot": {
          // Every metric's parts, the first from the page read, as a drawn
          // trend gets every tab.
          const pivot = pivotOf(inputs);
          if (pivot === null) throw new Error("Pivot inputs missing");
          const data = await Promise.all(
            pivot.metrics.map(async (ref, index) => ({
              metric: ref.metric,
              parts: Object.fromEntries(
                await Promise.all(
                  pivotParts(pivot).map(
                    async (part) =>
                      [
                        part,
                        await queryPart(
                          client,
                          pivotPartQuery(
                            inputs,
                            index,
                            part,
                            props.filters,
                            props.parameter,
                            viewer ?? undefined,
                            descriptors,
                            pivotMetricPlanned(index)
                              ? partSource(read, partNames.pivot(index, part))
                              : undefined,
                          ),
                          read,
                          signal,
                        ).then(scriptResult),
                      ] as const,
                  ),
                ),
              ),
            })),
          );
          return { datasets: {}, data };
        }
        case "profit_and_loss":
          // A script gets the statement as the block draws it: its lines,
          // their totals and comparisons, and each step's column.
          return {
            datasets: {},
            data: await queryPart(
              client,
              profitAndLossQuery(
                inputs,
                props.filters,
                props.parameter,
                descriptors,
                viewer ?? undefined,
                read,
              ),
              read,
              signal,
            ).then((statement) => {
              if (statement.withheld.length > 0) throw scriptWithheld();
              return statement;
            }),
          };
        default:
          throw new Error("This block has no shared data reader");
      }
    },
  });
