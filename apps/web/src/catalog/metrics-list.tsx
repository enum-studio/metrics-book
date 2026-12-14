import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { treeQuery } from "../api/catalog";
import { LINK_CARD_TARGET } from "../shell/link-card";
import { Breadcrumbs, catalogCrumb } from "../shell/page";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { byTier, type Domain, nestedDomains } from "../shell/tree";
import { DefinitionRow, DefinitionRows } from "./definition-rows";
import { TierMark } from "./home/page";
import { ListFilter, matches } from "./list-filter";
import { allMetrics, counted, folderOf } from "./metrics";

const route = getRouteApi("/shell/tree/catalog/metrics");

type Folder = { key: string; trail: string[]; metrics: Domain["metrics"] };

/** Every folder that holds metrics itself, with the names on the way to it. */
const folders = (domains: Domain[], above: string[] = []): Folder[] =>
  domains.flatMap((domain) => {
    const trail = [...above, domain.label];
    return [
      { key: domain.key, trail, metrics: byTier(domain.metrics) },
      ...folders(domain.domains, trail),
    ];
  });

/** One level's folders as a switch, each with how many metrics it holds. */
function Choices({
  label,
  within,
  domains,
  open,
}: {
  label: string;
  /** The folder the choices are in, or none for the areas. */
  within?: string;
  domains: Domain[];
  open: string | undefined;
}) {
  const choices = [
    { area: within, label: "All", count: undefined },
    ...domains.map((domain) => ({
      area: folderOf(domain),
      label: domain.label,
      count: allMetrics(domain).length,
    })),
  ];
  return (
    <nav aria-label={label} className="mb-segmented max-w-full flex-wrap">
      {choices.map((choice) => (
        <Link
          key={choice.label}
          to="/catalog/metrics"
          search={(previous) => ({ ...previous, area: choice.area })}
          replace
          resetScroll={false}
          activeOptions={{ explicitUndefined: true }}
          activeProps={{}}
          aria-current={open === choice.area ? "page" : undefined}
        >
          {choice.label}
          {choice.count !== undefined && (
            <span className="ml-1.5 font-normal text-ink-muted tabular-nums">
              {choice.count}
            </span>
          )}
        </Link>
      ))}
    </nav>
  );
}

/** Every metric the reader may see, by folder, with what each one means. */
export default function MetricList() {
  const { area, q } = route.useSearch();
  const tree = useQuery(treeQuery);
  if (tree.isPending) return <Loading what="metrics" />;
  if (tree.error) return <ErrorState error={tree.error} />;
  const areas = nestedDomains(tree.data.domains);
  // The folder the address names, with every folder around it.
  const path: Domain[] = [];
  for (let level = areas; ;) {
    const next = level.find(
      (domain) =>
        area === folderOf(domain) || area?.startsWith(`${folderOf(domain)}.`),
    );
    if (next === undefined) break;
    path.push(next);
    level = next.domains;
  }
  const open = path.at(-1);
  const found = folders(areas)
    .filter(
      ({ key }) =>
        open === undefined ||
        key === open.key ||
        key.startsWith(`${open.key}.`),
    )
    .map((folder) => ({
      ...folder,
      metrics: folder.metrics.filter((metric) =>
        matches(q, [
          metric.label ?? sentence(metric.name),
          metric.name,
          metric.summary,
          ...(metric.aliases ?? []),
          ...folder.trail,
        ]),
      ),
    }))
    .filter(({ metrics }) => metrics.length > 0);
  // A group's heading names it once, over the boxes of the folders in it.
  const groups = Map.groupBy(found, ({ trail }) =>
    trail.slice(0, -1).join(" / "),
  );
  const shown = found.reduce((total, { metrics }) => total + metrics.length, 0);
  const total = areas.flatMap(allMetrics).length;
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">Metrics</h1>
      {total === 0 ? (
        <EmptyState title="No metrics yet">
          There are no metrics you can see. Ask your admin about access, or add
          metrics to the project through a pull request.
        </EmptyState>
      ) : (
        <>
          <p className="page-note" role="status">
            {shown === total
              ? `${counted(total, "metric")} in ${counted(found.length, "folder")}`
              : `${String(shown)} of ${counted(total, "metric")}`}
          </p>
          <div className="mt-4 mb-4 flex flex-col items-start gap-2.5">
            <ListFilter to="/catalog/metrics" q={q} label="Find a metric" />
            {areas.length > 1 && (
              <Choices
                label="Area"
                domains={areas}
                open={path[0] && folderOf(path[0])}
              />
            )}
            {path[0] !== undefined && path[0].domains.length > 1 && (
              <Choices
                label={`Folders in ${path[0].label}`}
                within={folderOf(path[0])}
                domains={path[0].domains}
                open={folderOf(path[1] ?? path[0])}
              />
            )}
          </div>
          {shown === 0 ? (
            <EmptyState title="No metric matches">
              Try another word, or choose All.
            </EmptyState>
          ) : (
            <div className="flex flex-col gap-9">
              {[...groups].map(([group, boxes]) => (
                <section
                  key={group}
                  aria-label={group || "Metrics"}
                  className="flex flex-col gap-4"
                >
                  {group !== "" && (
                    <h2 className="section-title flex items-baseline gap-2 text-heading">
                      {group}
                      <span className="font-sans text-meta font-normal text-ink-muted tabular-nums">
                        {boxes.reduce(
                          (count, { metrics }) => count + metrics.length,
                          0,
                        )}
                      </span>
                    </h2>
                  )}
                  {boxes.map((folder) => (
                    <DefinitionRows
                      key={folder.key}
                      title={folder.trail.at(-1)}
                      count={folder.metrics.length}
                    >
                      {folder.metrics.map((metric) => (
                        <DefinitionRow
                          key={`${metric.dataset}/${metric.name}`}
                          name={
                            <Link
                              to="/catalog/metrics/$dataset/$metric"
                              params={{
                                dataset: metric.dataset,
                                metric: metric.name,
                              }}
                              className={LINK_CARD_TARGET}
                            >
                              {metric.label ?? sentence(metric.name)}
                            </Link>
                          }
                          mark={<TierMark tier={metric.tier} />}
                        >
                          {metric.summary}
                        </DefinitionRow>
                      ))}
                    </DefinitionRows>
                  ))}
                </section>
              ))}
            </div>
          )}
        </>
      )}
      {tree.data.truncated && (
        <p className="mt-4 text-ink-muted">
          Not every metric is listed here. Use search to find the rest.
        </p>
      )}
    </>
  );
}
