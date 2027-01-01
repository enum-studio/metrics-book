import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { treeQuery, type Tree } from "../../../api/catalog";
import { sentence } from "../../../shell/text";
import { BlockEmpty, BlockFailure } from "../state";

import type { Metric } from "../../../catalog/metrics";
import { BlockSkeleton } from "../skeleton";
export {
  allMetrics,
  counted,
  TIERS,
  type Metric,
} from "../../../catalog/metrics";
export const tag = (metric: Metric, family: string) =>
  metric.tags
    ?.find((value) => value.startsWith(`${family}:`))
    ?.slice(family.length + 1);
export const buildingBlock = (metric: Metric) =>
  tag(metric, "role") === "building_block";
export const metricLabel = (metric: Metric) =>
  metric.label ?? sentence(metric.name);
const IMPORTANCE = ["critical", "high", "medium", "low"];
export const byImportance = (
  metrics: Metric[],
  readingOrder: readonly string[] = [],
) =>
  metrics.toSorted((left, right) => {
    const rank = (metric: Metric) => {
      const at = IMPORTANCE.indexOf(tag(metric, "importance") ?? "");
      return at < 0 ? IMPORTANCE.length : at;
    };
    const position = (metric: Metric) => {
      const at = readingOrder.indexOf(metric.name);
      return at < 0 ? readingOrder.length : at;
    };
    return (
      rank(left) - rank(right) ||
      position(left) - position(right) ||
      metricLabel(left).localeCompare(metricLabel(right))
    );
  });
export function ReadingCatalog({
  children,
}: {
  children: (tree: Tree) => ReactNode;
}) {
  const tree = useQuery(treeQuery);
  const { data, error } = tree;
  if (error !== null) return <BlockFailure error={error} />;
  if (data === undefined)
    return <BlockSkeleton what="the catalog" shape="list" waits={[tree]} />;
  if (data.domains.length === 0 && data.terms.length === 0)
    return <BlockEmpty>No definitions are visible.</BlockEmpty>;
  return (
    <>
      {children(data)}
      {data.truncated && (
        <p className="text-ink-muted">
          Not every definition is listed. Use catalog search to find the rest.
        </p>
      )}
    </>
  );
}
