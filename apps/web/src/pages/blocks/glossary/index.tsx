import { useContext, useState } from "react";
import { PageDefinition } from "../../definition-context";
import type { Tree } from "../../../api/catalog";
import { title } from "../../../catalog/terms/data";
import { DataRow, DataTable } from "../../../shell/data-table";
import { sentence } from "../../../shell/text";
import { useCsvLines } from "../block-csv";
import type { BlockProps } from "../types";
import { BlockEmpty } from "../state";
import {
  allMetrics,
  metricLabel,
  ReadingCatalog,
  type Metric,
} from "../metric-list/data";
import { MetricName } from "../../../catalog/metric/metric-name";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import { ShortText } from "../../../catalog/short-text";

function RelatedMetrics({
  tree,
  term,
  byName,
}: {
  tree: Tree;
  term: Tree["terms"][number];
  byName: Map<string, Metric>;
}) {
  const [expanded, setExpanded] = useState(false);
  const metrics = (
    term.related_metrics?.flatMap((name) => byName.get(name) ?? []) ?? []
  ).sort((left, right) => metricLabel(left).localeCompare(metricLabel(right)));
  return metrics.length === 0 ? (
    <span>No related metrics</span>
  ) : (
    <div>
      <ul className="space-y-1">
        {(expanded ? metrics : metrics.slice(0, 5)).map((metric) => (
          <li key={`${metric.dataset}.${metric.name}`}>
            <MetricLink
              dataset={metric.dataset}
              metric={metric.name}
              className="link"
            >
              <MetricName
                tree={tree}
                dataset={metric.dataset}
                metric={metric.name}
              >
                {metricLabel(metric)}
              </MetricName>
            </MetricLink>
          </li>
        ))}
      </ul>
      {metrics.length > 5 && (
        <button
          type="button"
          className="link mt-1"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
          }}
        >
          {expanded ? "Show fewer" : `and ${String(metrics.length - 5)} more`}
        </button>
      )}
    </div>
  );
}
export function GlossaryTerms({
  tree,
  group,
  skipNamePatterns = false,
  download = false,
}: {
  /** The terms are the block's file. */
  download?: boolean;
  tree: Tree;
  group?: unknown;
  skipNamePatterns?: boolean;
}) {
  const prose = useContext(PageDefinition)?.kind === "guide";
  const byName = new Map(
    allMetrics(tree).map((metric) => [
      `${metric.dataset}.${metric.name}`,
      metric,
    ]),
  );
  const terms = tree.terms
    .filter(
      (term) =>
        (group === undefined || term.group === group) &&
        (!skipNamePatterns || term.group !== "name_patterns"),
    )
    .sort((left, right) => title(left).localeCompare(title(right)));
  const groups = [
    ...Map.groupBy(terms, (term) => term.group ?? "other_terms"),
  ].sort(
    ([left], [right]) =>
      Number(left === "other_terms") - Number(right === "other_terms") ||
      left.localeCompare(right),
  );
  useCsvLines(
    ["Term", "Definition", "Related metrics"],
    download
      ? terms.map((term) => [
          title(term),
          term.summary,
          (term.related_metrics ?? [])
            .flatMap((name) => {
              const metric = byName.get(name);
              return metric === undefined ? [] : [metricLabel(metric)];
            })
            .join("; "),
        ])
      : null,
  );
  if (terms.length === 0)
    return <BlockEmpty>No terms are visible in this group.</BlockEmpty>;
  return (
    <div className="space-y-4">
      {groups.map(([name, entries]) => (
        <section key={name}>
          <h3 className="look-label text-label text-ink-secondary mb-2">
            {sentence(name)}
          </h3>
          {prose ? (
            // In a guide the terms read as the prose's table.
            <table aria-label={sentence(name)}>
              <thead>
                <tr>
                  <th scope="col">Term</th>
                  <th scope="col">Definition</th>
                  <th scope="col">Related metrics</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((term) => (
                  <tr key={term.id}>
                    <td>
                      <a href={`/catalog/terms/${encodeURIComponent(term.id)}`}>
                        {title(term)}
                      </a>
                    </td>
                    <td>
                      <ShortText text={term.summary ?? ""} />
                    </td>
                    <td>
                      <RelatedMetrics tree={tree} term={term} byName={byName} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <DataTable
              label={sentence(name)}
              head={["Term", "Definition", "Related metrics"]}
            >
              {entries.map((term) => (
                <DataRow
                  key={term.id}
                  lead={1}
                  cells={[
                    <a
                      href={`/catalog/terms/${encodeURIComponent(term.id)}`}
                      className="link"
                    >
                      {title(term)}
                    </a>,
                    <ShortText text={term.summary ?? ""} />,
                    <RelatedMetrics tree={tree} term={term} byName={byName} />,
                  ]}
                />
              ))}
            </DataTable>
          )}
        </section>
      ))}
    </div>
  );
}
export default function Glossary({ inputs, hasNaming }: BlockProps) {
  return (
    <ReadingCatalog>
      {(tree) => (
        <GlossaryTerms
          tree={tree}
          group={inputs.group}
          skipNamePatterns={hasNaming}
          download
        />
      )}
    </ReadingCatalog>
  );
}
