import { Link } from "@tanstack/react-router";
import { sentence, shownName } from "../../shell/text";
import { words } from "../formula/formula";
import type { Metric } from "./queries";

type Edge = NonNullable<Metric["tree_edges"]>[number];

const JOIN = { sum: "+", product: "×", ratio: "÷" } as const;
const KIND = { sum: "a sum", product: "a product", ratio: "a ratio" } as const;

/** The formula the tree proves: this metric as the sum, product or ratio of its children, each linked. */
export function TreeFormula({
  metric,
  edges,
}: {
  metric: { name: string; label: string | null };
  edges: Edge[];
}) {
  const name = metric.label ?? sentence(words(metric.name));
  return (
    <ul aria-label="Formula from the tree" className="space-y-1">
      {edges.map((edge, index) =>
        edge.children.some((child) => !child.visible) ? (
          // One term the reader may not see: the equation would mislead, so only the parent shows.
          <li key={index} className="break-words" data-collapsed-edge>
            <strong>{name}</strong> is {KIND[edge.operator]} of metrics not all
            visible to you
          </li>
        ) : (
          <li key={index} className="break-words">
            <strong>{name}</strong> ={" "}
            {edge.children.map((child, position) => {
              if (!child.visible) return null;
              const minus = edge.operator === "sum" && child.sign === -1;
              const lead =
                position === 0
                  ? minus
                    ? "-"
                    : ""
                  : ` ${minus ? "-" : JOIN[edge.operator]} `;
              return (
                <span key={position}>
                  {lead}
                  <Link
                    to="/catalog/metrics/$dataset/$metric"
                    params={{ dataset: child.dataset, metric: child.metric }}
                    title={child.date ?? child.metric}
                    className="link"
                  >
                    {shownName(child, words(child.metric))}
                  </Link>
                </span>
              );
            })}
          </li>
        ),
      )}
    </ul>
  );
}
