import { useQueries, useQuery } from "@tanstack/react-query";
import { Fragment, useCallback, useState, type ReactNode } from "react";
import { treeQuery, type Tree } from "../../../api/catalog";
import { metricQuery, operands } from "../../../catalog/metric/queries";
import { MetricName } from "../../../catalog/metric/metric-name";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import { sentence } from "../../../shell/text";
import { useBlockRead } from "../../page-read";
import {
  figureFilters,
  figureSource,
  GuideFigure,
  isHidden,
  NotVisible,
  PeriodCaption,
} from "../guide/value";
import type { CardMetric } from "../metric-card/metric-card";
import { usePageViewer, usePageMetricReads } from "../../viewer";
import "./equation.css";
import { tileQuery } from "../data";
import { BlockEmpty, BlockFailure } from "../state";
import { metricRef, type BlockProps } from "../types";
import { BlockSkeleton } from "../skeleton";

type Target = { dataset: string; metric: string };

export function EquationContent({
  metric,
  tree,
  dataset,
  figure,
  collapsed = false,
}: {
  metric: CardMetric;
  tree: Tree;
  dataset: string;
  /** The value and change under a card's name; a card has none when this is left out. */
  figure?: (target: Target, result: boolean) => ReactNode;
  /** A term's value is not visible to the reader: show the parent alone. */
  collapsed?: boolean;
}) {
  const resolve = operands(tree, dataset);
  const card = (name: string, owner?: string, result = false) => {
    const operand = resolve(name);
    const target = operand?.target ?? {
      dataset: owner ?? dataset,
      metric: name,
    };
    return (
      <div
        data-equation-card
        data-result={result ? "" : undefined}
        className={`relative flex min-w-0 w-full flex-col gap-2 rounded-card border p-4 md:w-auto md:flex-1 ${result ? "border-accent bg-accent-soft" : "border-border bg-surface"}`}
      >
        <MetricLink
          {...target}
          // On a phone the whole card is the link's target (equation.css); side by
          // side, the label takes the slack so every card's value sits level.
          className={`equation-link md:mb-auto ${result ? "font-semibold text-ink" : "text-accent"}`}
        >
          <MetricName tree={tree} {...target}>
            {operand?.label ?? sentence(name)}
          </MetricName>
        </MetricLink>
        {figure?.(target, result)}
      </div>
    );
  };
  // A sum with a term the reader may not see shows the parent alone. Visible
  // terms beside it would give the hidden one away by subtraction.
  if (collapsed || metric.where_it_sits?.incomplete === true)
    return (
      <div
        data-equation
        data-hidden-terms
        className="flex min-w-0 flex-col items-center gap-3 md:flex-row md:flex-wrap md:items-stretch"
      >
        <div
          data-equation-card
          className="flex min-w-0 w-full flex-col gap-2 rounded-card border border-dashed border-border bg-sunken p-4 md:w-auto md:flex-1"
        >
          <NotVisible />
        </div>
        <span
          data-equation-sign
          className="self-center text-heading"
          aria-label="equals"
        >
          =
        </span>
        {card(metric.name, undefined, true)}
      </div>
    );
  const children = metric.where_it_sits?.children ?? [];
  if (children.length === 0)
    return <BlockEmpty>This metric has no sum in the metric tree.</BlockEmpty>;
  return (
    <div
      data-equation
      className="flex min-w-0 flex-col items-center gap-3 md:flex-row md:flex-wrap md:items-stretch"
    >
      {children.map((child, index) => (
        <Fragment key={child.metric}>
          {(index > 0 || child.sign === -1) && (
            <span
              data-equation-sign
              className="self-center text-heading"
              aria-label={child.sign === -1 ? "minus" : "plus"}
            >
              {child.sign === -1 ? "−" : "+"}
            </span>
          )}
          {card(child.metric, child.dataset)}
        </Fragment>
      ))}
      <span
        data-equation-sign
        className="self-center text-heading"
        aria-label="equals"
      >
        =
      </span>
      {card(metric.name, undefined, true)}
    </div>
  );
}
function Sum({ reference, props }: { reference: Target; props: BlockProps }) {
  const detail = useQuery(metricQuery(reference.dataset, reference.metric));
  const tree = useQuery(treeQuery);
  const [termHidden, setTermHidden] = useState(false);
  const hideTerms = useCallback(() => {
    setTermHidden(true);
  }, []);
  // Every term's value is read here too, from the cache GuideFigure shares, so
  // no figure is drawn until the answers are in and the terms known to be visible.
  const terms = detail.data?.where_it_sits?.children ?? [];
  const figures = figureFilters(props.filters, props.filtered === true, [
    reference,
  ]);
  const viewer = usePageViewer(true);
  const read = useBlockRead();
  const reads = usePageMetricReads(
    viewer,
    terms.map((term) => ({
      dataset: term.dataset ?? reference.dataset,
      metric: term.metric,
    })),
  );
  const answers = useQueries({
    queries: terms.map((term, index) => {
      const target = {
        dataset: term.dataset ?? reference.dataset,
        metric: term.metric,
      };
      const query = tileQuery(
        target,
        figures,
        props.parameter,
        false,
        reads[index] ?? undefined,
        figureSource(read ?? undefined, target),
      );
      return reads[index] === null || read === null
        ? { ...query, enabled: false }
        : query;
    }),
  });
  const error = detail.error ?? tree.error;
  if (isHidden(error)) return <NotVisible />;
  if (error) return <BlockFailure error={error} />;
  if (detail.data === undefined || tree.data === undefined)
    return (
      <BlockSkeleton
        what="the metric equation"
        shape="tiles"
        waits={[detail, tree]}
      />
    );
  const { range, comparison } = figures;
  const anyHidden = answers.some((answer) => isHidden(answer.error));
  // Wait only for a term's first answer. Once one has failed, each card shows
  // its own state: a card mounting on a failed read refetches it, and going
  // back to the wait would unmount the cards and refetch again, without end.
  if (
    !anyHidden &&
    answers.some((answer) => answer.isLoading && answer.errorUpdateCount === 0)
  )
    return (
      <BlockSkeleton
        what="the metric equation"
        shape="tiles"
        waits={[detail, tree]}
      />
    );
  return (
    <div className="space-y-2">
      <EquationContent
        metric={detail.data}
        tree={tree.data}
        dataset={reference.dataset}
        collapsed={termHidden || anyHidden}
        figure={(target, result) => (
          <GuideFigure
            metric={target}
            filters={props.filters}
            parameter={props.parameter}
            filtered={props.filtered}
            onHidden={result ? undefined : hideTerms}
          />
        )}
      />
      <PeriodCaption range={range} comparison={comparison} />
    </div>
  );
}
export default function Equation(props: BlockProps) {
  const reference = metricRef(props.inputs.metric);
  return reference === undefined ? (
    <BlockEmpty>This block names no metric.</BlockEmpty>
  ) : (
    <Sum reference={reference} props={props} />
  );
}
