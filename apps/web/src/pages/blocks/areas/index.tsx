import { sentence } from "../../../shell/text";
import type { BlockProps } from "../types";
import { BlockEmpty } from "../state";
import {
  allMetrics,
  buildingBlock,
  byImportance,
  counted,
  ReadingCatalog,
  tag,
  metricLabel,
} from "../metric-list/data";
import { MetricName } from "../../../catalog/metric/metric-name";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import { FiguresCaption, GuideFigure } from "../guide/value";

export default function Areas(props: BlockProps) {
  const { inputs, areas = [] } = props;
  return (
    <ReadingCatalog>
      {(tree) => {
        const metrics = allMetrics(tree).filter(
          (metric) => !buildingBlock(metric),
        );
        const names = [...new Set(metrics.map((metric) => metric.area))].filter(
          Boolean,
        );
        const selected = names.filter(
          (name) => !Array.isArray(inputs.areas) || inputs.areas.includes(name),
        );
        const cards = selected
          .map(
            (name) =>
              areas.find((area) => area.name === name) ?? {
                name,
                label: sentence(name),
                question: "",
              },
          )
          .sort(
            (left, right) =>
              (left.order ?? 0) - (right.order ?? 0) ||
              left.label.localeCompare(right.label),
          );
        if (cards.length === 0)
          return <BlockEmpty>No areas are visible.</BlockEmpty>;
        return (
          <div className="space-y-2">
            <div className="grid gap-(--density-gap) md:grid-cols-2 2xl:grid-cols-3">
              {cards.map((area) => {
                const own = metrics.filter(
                  (metric) => metric.area === area.name,
                );
                const headlines = byImportance(
                  own.filter(
                    (metric) =>
                      metric.tier === "north_star" &&
                      tag(metric, "importance") === "critical",
                  ),
                );
                return (
                  <article
                    key={area.name}
                    className="panel flex min-w-0 flex-col gap-2 bg-surface"
                  >
                    <h3 className="text-section font-semibold text-ink">
                      {area.label}
                    </h3>
                    {area.line && (
                      <p className="text-meta text-ink-muted">{area.line}</p>
                    )}
                    <p className="text-ink-secondary">{area.question}</p>
                    {headlines.length > 0 && (
                      <ul className="space-y-1">
                        {headlines.map((metric) => (
                          <li
                            key={metric.name}
                            data-area-headline
                            className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3"
                          >
                            <MetricLink
                              dataset={metric.dataset}
                              metric={metric.name}
                              className="link min-w-0 truncate"
                            >
                              <MetricName
                                tree={tree}
                                dataset={metric.dataset}
                                metric={metric.name}
                              >
                                {metricLabel(metric)}
                              </MetricName>
                            </MetricLink>
                            <GuideFigure
                              metric={{
                                dataset: metric.dataset,
                                metric: metric.name,
                              }}
                              filters={props.filters}
                              parameter={props.parameter}
                              filtered={props.filtered}
                              size="line"
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                    <a
                      href={`/catalog?${new URLSearchParams({ area: area.name })}`}
                      // A phone's 44 px target, a row as tall as the tap.
                      className="link max-sm:inline-flex max-sm:min-h-(--tap) max-sm:items-center pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:items-center"
                    >
                      {counted(own.length, "metric")} in {area.label}
                    </a>
                  </article>
                );
              })}
            </div>
            <FiguresCaption filters={props.filters} filtered={props.filtered} />
          </div>
        );
      }}
    </ReadingCatalog>
  );
}
