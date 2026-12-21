import { useState } from "react";
import type { Tree } from "../../../api/catalog";
import { DataRow, DataTable } from "../../../shell/data-table";
import { sentence } from "../../../shell/text";
import { useBlockView } from "../../block-choices";
import { useCsvLines } from "../block-csv";
import type { BlockProps } from "../types";
import { BlockEmpty } from "../state";
import {
  allMetrics,
  buildingBlock,
  metricLabel,
  ReadingCatalog,
  tag,
  TIERS,
} from "./data";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import { ShortText } from "../../../catalog/short-text";

function MetricList({
  tree,
  search,
  areas,
  metricSearch,
  show,
}: {
  tree: Tree;
  show: number;
  search: boolean;
  areas: BlockProps["areas"];
  metricSearch: BlockProps["metricSearch"];
}) {
  const [localQuery, setQuery] = useState("");
  const [every, setEvery] = useBlockView("metric_list", "all");
  const expanded = every === "1";
  const query = metricSearch?.value ?? localQuery;
  const metrics = allMetrics(tree)
    .filter((metric) =>
      [metricLabel(metric), metric.name, ...(metric.aliases ?? [])].some(
        (value) => value.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    )
    .sort((left, right) => metricLabel(left).localeCompare(metricLabel(right)));
  const words = (value: string | undefined) =>
    value === undefined ? "Not specified" : sentence(value);
  const HEAD = [
    "Metric",
    "Definition",
    "Area",
    "Tier",
    "Importance",
    "Owning team",
  ];
  const cells = (metric: (typeof metrics)[number]) => [
    areas?.find((area) => area.name === metric.area)?.label ??
      sentence(metric.area),
    metric.tier === null
      ? "Not specified"
      : (TIERS[metric.tier] ?? words(metric.tier)),
    words(tag(metric, "importance")),
    words(tag(metric, "owner")),
  ];
  // The file has every match, not only the rows shown first.
  useCsvLines(
    HEAD,
    metrics.map((metric) => [
      metricLabel(metric),
      metric.summary,
      ...cells(metric),
    ]),
  );
  return (
    <>
      {search && (
        <label className="mb-3 flex flex-col gap-1 text-ink-secondary">
          Search metrics
          <input
            type="search"
            className="field w-full"
            value={query}
            placeholder="Name, key or alias"
            onChange={(event) => {
              setQuery(event.target.value);
              setEvery(undefined);
              metricSearch?.change(event.target.value);
            }}
          />
        </label>
      )}
      {metrics.length === 0 ? (
        <BlockEmpty>No metrics match your search.</BlockEmpty>
      ) : (
        <DataTable label="All metrics" head={HEAD}>
          {(expanded ? metrics : metrics.slice(0, show)).map((metric) => (
            <DataRow
              key={metric.name}
              lead={1}
              cells={[
                <>
                  <MetricLink
                    dataset={metric.dataset}
                    metric={metric.name}
                    className="link"
                    title={metric.name}
                  >
                    {metricLabel(metric)}
                  </MetricLink>
                  {buildingBlock(metric) && (
                    <p className="text-meta text-ink-muted">Building block</p>
                  )}
                </>,
                <ShortText text={metric.summary ?? ""} />,
                ...cells(metric),
              ]}
            />
          ))}
        </DataTable>
      )}
      {metrics.length > show && (
        <button
          type="button"
          className="mb-button mt-3"
          aria-expanded={expanded}
          onClick={() => {
            setEvery(expanded ? undefined : "1");
          }}
        >
          {expanded
            ? `Show the first ${String(show)}`
            : `Show all ${String(metrics.length)}`}
        </button>
      )}
    </>
  );
}
export default function MetricListBlock({
  inputs,
  areas,
  metricSearch,
}: BlockProps) {
  return (
    <ReadingCatalog>
      {(tree) => (
        <MetricList
          tree={tree}
          search={inputs.search !== false}
          areas={areas}
          metricSearch={metricSearch}
          show={typeof inputs.show === "number" ? inputs.show : 3}
        />
      )}
    </ReadingCatalog>
  );
}
