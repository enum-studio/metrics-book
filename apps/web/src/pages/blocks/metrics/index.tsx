import type { Tree } from "../../../api/catalog";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import { useBlockView } from "../../block-choices";
import { FiguresCaption, GuideFigure } from "../guide/value";
import {
  allMetrics,
  buildingBlock,
  byImportance,
  ReadingCatalog,
  TIERS,
  tag,
  metricLabel,
  type Metric,
} from "../metric-list/data";
import { BlockEmpty } from "../state";
import type { BlockProps } from "../types";
import { sentence as words } from "../../../shell/text";
import { ShortText } from "../../../catalog/short-text";

/** What each tier does for the area, in the order a reader takes it in. */
export const TIER_ROWS = [
  ["north_star", "What it aims at"],
  ["driver", "What moves it"],
  ["guardrail", "What must not break"],
  ["diagnostic", "What explains it"],
] as const;

/** A plan metric is read on the Budget tab, never as a card of its own. */
const plan = (metric: Metric) => metric.name.startsWith("plan_");

function MetricCardView({
  metric,
  props,
}: {
  metric: Metric;
  props: BlockProps;
}) {
  const importance = tag(metric, "importance");
  return (
    <article
      data-metric-card
      className="panel flex min-w-0 flex-col gap-2 bg-surface"
    >
      <div className="flex min-w-0 items-start justify-between gap-2">
        <MetricLink
          dataset={metric.dataset}
          metric={metric.name}
          className="link min-w-0 break-words font-semibold"
          title={metric.name}
        >
          {metricLabel(metric)}
        </MetricLink>
        {(importance === "critical" || importance === "high") && (
          <span data-importance={importance} className="badge shrink-0">
            {words(importance)}
          </span>
        )}
      </div>
      {metric.summary !== undefined && metric.summary !== null && (
        <p className="text-ink-secondary">
          <ShortText text={metric.summary} />
        </p>
      )}
      <GuideFigure
        metric={{ dataset: metric.dataset, metric: metric.name }}
        filters={props.filters}
        parameter={props.parameter}
        filtered={props.filtered}
        size="line"
      />
    </article>
  );
}

function Metrics({
  tree,
  props,
  show,
}: {
  tree: Tree;
  props: BlockProps;
  show: number;
}) {
  const [every, setEvery] = useBlockView("metrics", "all");
  const expanded = every === "1";
  const { area } = props.inputs;
  const { areas } = props;
  const metrics = byImportance(
    allMetrics(tree).filter(
      (metric) =>
        metric.area === area && !buildingBlock(metric) && !plan(metric),
    ),
    areas
      ?.find((entry) => entry.name === area)
      ?.metrics?.map((metric) => metric.metric),
  );
  if (metrics.length === 0)
    return <BlockEmpty>No metrics are visible in this area.</BlockEmpty>;
  const rows = [
    ...TIER_ROWS.map(
      ([tier, heading]) =>
        [
          heading,
          TIERS[tier] ?? words(tier),
          metrics.filter((metric) => metric.tier === tier),
        ] as const,
    ),
    // A metric with no known tier still belongs to its area.
    [
      "Other metrics",
      "",
      metrics.filter(
        (metric) => !TIER_ROWS.some(([tier]) => tier === metric.tier),
      ),
    ] as const,
  ].filter(([, , list]) => list.length > 0);
  // `show` is a block total, filled tier by tier in tier order.
  let left = expanded ? metrics.length : show;
  const shown = rows.map(([heading, word, list]) => {
    const take = list.slice(0, Math.max(left, 0));
    left -= take.length;
    return [heading, word, take] as const;
  });
  const hidden = metrics.length > show;
  return (
    <div
      id={typeof area === "string" ? `metrics-${area}` : undefined}
      className="space-y-6"
    >
      {shown
        .filter(([, , list]) => list.length > 0)
        .map(([heading, word, list]) => (
          <section key={heading} data-tier-row={heading} className="space-y-3">
            <h3 className="flex flex-wrap items-baseline gap-2">
              <span className="text-section font-semibold text-ink">
                {heading}
              </span>
              {word !== "" && (
                <span className="text-meta text-ink-muted">{word}</span>
              )}
            </h3>
            <div className="grid gap-(--density-gap) md:grid-cols-2 2xl:grid-cols-3">
              {list.map((metric) => (
                <MetricCardView
                  key={metric.name}
                  metric={metric}
                  props={props}
                />
              ))}
            </div>
          </section>
        ))}
      <FiguresCaption filters={props.filters} filtered={props.filtered} />
      {hidden && (
        <button
          type="button"
          className="mb-button"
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
    </div>
  );
}
export default function MetricsBlock(props: BlockProps) {
  const show = typeof props.inputs.show === "number" ? props.inputs.show : 3;
  return (
    <ReadingCatalog>
      {(tree) => <Metrics tree={tree} props={props} show={show} />}
    </ReadingCatalog>
  );
}
