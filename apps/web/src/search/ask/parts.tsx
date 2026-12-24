import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { treeQuery } from "../../api/catalog";
import { splitMetricName } from "../../catalog/metric/identity";
import { sentence } from "../../shell/text";
import { KindLink } from "../../shell/ui";

/** What an answer opens with: what it is, and Close, in the same place in every state. */
export function AnswerHead({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <p role="status" className="min-w-0">
        {children}
      </p>
      <button type="button" className="mb-button" onClick={onClose}>
        Close
      </button>
    </div>
  );
}

/** A metric, `dataset.metric`, as a button to its definition. */
export function MetricLink({ name, verb }: { name: string; verb?: string }) {
  const tree = useQuery(treeQuery).data;
  const { dataset, metric } = splitMetricName(name);
  const label =
    tree?.domains
      .flatMap((domain) => domain.metrics)
      .find((each) => each.name === metric && each.dataset === dataset)
      ?.label ?? sentence(metric);
  return (
    <KindLink
      kind="metric"
      values={{ dataset, name: metric }}
      className="mb-button"
      render={(content) => (
        <Link
          to="/catalog/metrics/$dataset/$metric"
          params={{ dataset, metric }}
          className="mb-button"
        >
          {content}
        </Link>
      )}
    >
      {verb === undefined ? label : `${verb} ${label}`}
    </KindLink>
  );
}
