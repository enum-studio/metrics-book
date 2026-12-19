import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { treeQuery } from "../api/catalog";
import { LINK_CARD_TARGET } from "../shell/link-card";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { byTier } from "../shell/tree";
import { nestedDomains } from "./folders";
import { DefinitionRow } from "./definition-rows";
import { FolderList } from "./folder-list";
import { TierMark } from "./home/page";
import { ShortText } from "./short-text";

const route = getRouteApi("/shell/tree/catalog/metrics");

/** Every metric the reader may see, by folder, with what each one means. */
export default function MetricList() {
  const search = route.useSearch();
  const tree = useQuery(treeQuery);
  if (tree.isPending) return <Loading what="metrics" />;
  if (tree.error) return <ErrorState error={tree.error} />;
  return (
    <FolderList
      to="/catalog/metrics"
      title="Metrics"
      what="metric"
      domains={nestedDomains(tree.data.domains)}
      search={search}
      texts={(metric) => [
        metric.label ?? sentence(metric.name),
        metric.name,
        metric.summary,
        ...(metric.aliases ?? []),
      ]}
      order={byTier}
      empty={
        <EmptyState title="No metrics yet">
          There are no metrics you can see. Ask your admin about access, or add
          metrics to the project through a pull request.
        </EmptyState>
      }
      truncated={tree.data.truncated}
    >
      {(metric) => (
        <DefinitionRow
          key={`${metric.dataset}/${metric.name}`}
          name={
            <Link
              to="/catalog/metrics/$dataset/$metric"
              params={{ dataset: metric.dataset, metric: metric.name }}
              className={LINK_CARD_TARGET}
            >
              {metric.label ?? sentence(metric.name)}
            </Link>
          }
          mark={<TierMark tier={metric.tier} />}
        >
          {metric.summary && <ShortText text={metric.summary} />}
        </DefinitionRow>
      )}
    </FolderList>
  );
}
