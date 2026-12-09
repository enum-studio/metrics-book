import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Page, Refused, Result } from "../admin/ui";
import { metricParams } from "../catalog/metric/identity";
import { followsQuery, useFollow } from "../catalog/metric/ownership";
import { DataRow, DataTable } from "../shell/data-table";
import { LINK_CARD_TARGET } from "../shell/link-card";
import { EmptyState } from "../shell/states";
import { sentence } from "../shell/text";

export function FollowingList({
  metrics,
  pending,
  onUnfollow,
}: {
  metrics: string[];
  pending?: boolean;
  onUnfollow?: (metric: string) => void;
}) {
  if (metrics.length === 0)
    return (
      <EmptyState title="You follow no metrics yet">
        Follow a metric from its page to find it here.
      </EmptyState>
    );
  return (
    <DataTable
      label="Following"
      head={onUnfollow ? ["Metric", "Dataset", ""] : ["Metric", "Dataset"]}
    >
      {metrics.map((name) => {
        const params = metricParams(name);
        const metric = sentence(params.metric);
        return (
          <DataRow
            key={name}
            linked
            cells={[
              <Link
                key="metric"
                to="/catalog/metrics/$dataset/$metric"
                params={params}
                title={name}
                className={`link ${LINK_CARD_TARGET}`}
              >
                {metric}
              </Link>,
              <span title={params.dataset} key="dataset">
                {sentence(params.dataset)}
              </span>,
            ]}
            actions={
              onUnfollow && (
                <button
                  type="button"
                  className="mb-button"
                  disabled={pending}
                  aria-label={`Unfollow ${metric}`}
                  onClick={() => {
                    onUnfollow(name);
                  }}
                >
                  Unfollow
                </button>
              )
            }
          />
        );
      })}
    </DataTable>
  );
}
export function BrowseMetrics() {
  return (
    <Link to="/catalog" className="mb-button self-start">
      Browse metrics
    </Link>
  );
}

export default function Following() {
  const follows = useQuery(followsQuery);
  const change = useFollow();
  return (
    <Page
      title="Following"
      note="Open a followed metric or remove it from this list."
    >
      <BrowseMetrics />
      <Result query={follows} what="followed metrics">
        {({ metrics }) => (
          <FollowingList
            metrics={metrics}
            pending={change.isPending}
            onUnfollow={(metric) => {
              change.mutate({ metric, following: false });
            }}
          />
        )}
      </Result>
      <Refused error={change.error} />
    </Page>
  );
}
