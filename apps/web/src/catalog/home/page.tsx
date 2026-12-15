import { allMetrics, counted, folderOf, TIERS } from "../metrics";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { Children, type ReactNode } from "react";
import { ReaderCount } from "../../usage/reader-count";
import { LINK_CARD_TARGET, LinkCard } from "../../shell/link-card";
import { Breadcrumbs, catalogCrumb } from "../../shell/page";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { sentence } from "../../shell/text";
import { byTier } from "../../shell/tree";
import { type Domain, nestedDomains } from "../folders";
import { type Tree, treeQuery } from "../../api/catalog";

type Metric = Domain["items"][number];

const KEY_ROWS = 5;

export const allDomains = (domains: Domain[]): Domain[] =>
  domains.flatMap((domain) => [domain, ...allDomains(domain.domains)]);
export const findArea = (tree: Tree, target: string) =>
  allDomains(nestedDomains(tree.domains)).find(
    (domain) => domain.key === `domain:${target}`,
  );
export const findMetric = (tree: Tree, target: string) =>
  tree.domains
    .flatMap((domain) => domain.metrics)
    .find((metric) => `${metric.dataset}.${metric.name}` === target);

/** A reference row (a dataset, a term), drawn as a metric row is so the panels read alike. */
const REFERENCE_ROW =
  "-mx-2 flex min-h-8 items-center rounded px-2 py-1 pointer-coarse:min-h-(--tap)";

/** The tier, where it changes how a number is read: driver is the default, so only these two get a label. */
export function TierMark({ tier }: { tier: string | null }) {
  if (tier !== "north_star" && tier !== "guardrail") return null;
  return (
    <span
      className={`shrink-0 rounded-full px-2 text-meta leading-5 ${tier === "north_star" ? "bg-accent-soft font-medium text-accent" : "border border-border text-ink-muted"}`}
    >
      {TIERS[tier]}
    </span>
  );
}

export function MetricRow({ metric }: { metric: Metric }) {
  return (
    <LinkCard
      as="li"
      className="-mx-2 flex min-h-8 items-center justify-between gap-3 rounded px-2 py-1 pointer-coarse:min-h-(--tap)"
    >
      <Link
        to="/catalog/metrics/$dataset/$metric"
        params={{ dataset: metric.dataset, metric: metric.name }}
        className={`min-w-0 break-words text-ink ${LINK_CARD_TARGET}`}
      >
        {metric.label ?? sentence(metric.name)}
      </Link>
      <TierMark tier={metric.tier} />
      <ReaderCount kind="metric" target={`${metric.dataset}.${metric.name}`} />
    </LinkCard>
  );
}

export function Panel({
  title,
  count,
  note,
  more,
  linked = false,
  children,
}: {
  title: ReactNode;
  count?: string;
  note?: string;
  more?: ReactNode;
  /** The title is the panel's one `LINK_CARD_TARGET` link and opens the whole panel. */
  linked?: boolean;
  children?: ReactNode;
}) {
  const rows = Children.toArray(children);
  return (
    <section
      className={`panel flex min-w-0 flex-col${linked ? " link-card" : ""}`}
    >
      <h3 className="flex items-baseline justify-between gap-3 text-body font-semibold tracking-tight">
        {title}
        {count !== undefined && (
          <span className="shrink-0 text-meta font-normal text-ink-muted tabular-nums">
            {count}
          </span>
        )}
      </h3>
      {note !== undefined && (
        <p className="mt-0.5 text-meta text-ink-muted">{note}</p>
      )}
      {rows.length > 0 && <ul className="mt-3 flex-1">{rows}</ul>}
      {more !== undefined && <div className="mt-3 text-meta">{more}</div>}
    </section>
  );
}

export function AreaPanel({ domain }: { domain: Domain }) {
  const metrics = allMetrics(domain);
  return (
    <Panel
      title={
        <Link
          to="/catalog"
          search={{ area: folderOf(domain) }}
          className="row-link min-w-0 pointer-coarse:min-w-(--tap)"
        >
          {domain.label}
        </Link>
      }
      count={counted(metrics.length, "metric")}
      note={domain.domains.map((inner) => inner.label).join(" · ") || undefined}
      more={
        metrics.length > KEY_ROWS && (
          <Link
            to="/catalog"
            search={{ area: folderOf(domain) }}
            className="link inline-flex items-center gap-0.5 font-medium pointer-coarse:min-h-(--tap)"
          >
            View all {metrics.length}
            <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
          </Link>
        )
      }
    >
      {byTier(metrics)
        .slice(0, KEY_ROWS)
        .map((metric) => (
          <MetricRow key={`${metric.dataset}/${metric.name}`} metric={metric} />
        ))}
    </Panel>
  );
}

function Overview({ tree }: { tree: Tree }) {
  const areas = nestedDomains(tree.domains);
  const metrics = areas.flatMap(allMetrics);
  const terms = tree.terms.toSorted((a, b) =>
    (a.label ?? a.name).localeCompare(b.label ?? b.name),
  );
  return (
    <>
      <h1 className="page-title">Catalog</h1>
      <p className="page-note">
        {counted(metrics.length, "metric")} in{" "}
        {areas.length === 1 ? "1 area" : `${String(areas.length)} areas`}
      </p>
      {areas.length === 0 ? (
        <EmptyState title="No metrics yet">
          There are no metrics you can see. Ask your admin about access, or add
          metrics to the project through a pull request.
        </EmptyState>
      ) : (
        <div className="mt-6 grid gap-4 md:grid-cols-2 lg:gap-5 2xl:grid-cols-3">
          {areas.map((domain) => (
            <AreaPanel key={domain.key} domain={domain} />
          ))}
        </div>
      )}
      <section aria-label="Reference">
        <h2 className="section-title mt-8">Reference</h2>
        <div className="mt-3 grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          {tree.datasets.length > 0 && (
            <Panel
              title="Datasets"
              count={counted(tree.datasets.length, "dataset")}
            >
              {tree.datasets.map((dataset) => (
                <LinkCard as="li" key={dataset.id} className={REFERENCE_ROW}>
                  <Link
                    to="/catalog/datasets/$name"
                    params={{ name: dataset.name }}
                    className={`row-link ${LINK_CARD_TARGET}`}
                  >
                    {dataset.label ?? sentence(dataset.name)}
                  </Link>
                </LinkCard>
              ))}
            </Panel>
          )}
          {terms.length > 0 && (
            <Panel
              title="Terms"
              count={counted(terms.length, "term")}
              more={
                terms.length > KEY_ROWS && (
                  <Link
                    to="/catalog/terms"
                    className="link inline-flex items-center gap-0.5 font-medium pointer-coarse:min-h-(--tap)"
                  >
                    View all {terms.length}
                    <ChevronRight
                      size={13}
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  </Link>
                )
              }
            >
              {terms.slice(0, KEY_ROWS).map((term) => (
                <LinkCard as="li" key={term.id} className={REFERENCE_ROW}>
                  <Link
                    to="/catalog/terms/$name"
                    params={{ name: term.id }}
                    className={`row-link ${LINK_CARD_TARGET}`}
                  >
                    {term.label ?? sentence(term.name)}
                  </Link>
                </LinkCard>
              ))}
            </Panel>
          )}
          <Panel
            linked
            title={
              <Link
                to="/catalog/pages"
                className={`row-link ${LINK_CARD_TARGET}`}
              >
                Pages
              </Link>
            }
            note="See every team's pages in one list."
          />
          <Panel
            linked
            title={
              <Link
                to="/catalog/models"
                className={`row-link ${LINK_CARD_TARGET}`}
              >
                dbt models
              </Link>
            }
            note="Browse staging, intermediate and mart models."
          />
        </div>
      </section>
    </>
  );
}

/** One group of an area, with what nests inside it indented under its heading. */
function GroupRows({ domain }: { domain: Domain }) {
  return (
    <>
      {domain.items.length > 0 && (
        <ul>
          {byTier(domain.items).map((metric) => (
            <MetricRow
              key={`${metric.dataset}/${metric.name}`}
              metric={metric}
            />
          ))}
        </ul>
      )}
      {domain.domains.map((inner) => (
        <section
          key={inner.key}
          className="mt-3 border-l border-border pl-3 first:mt-1.5"
        >
          <h4 className="text-meta font-medium text-ink-secondary">
            {inner.label}
          </h4>
          <GroupRows domain={inner} />
        </section>
      ))}
    </>
  );
}

function Area({ domain }: { domain: Domain }) {
  const count = allMetrics(domain).length;
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">{domain.label}</h1>
      <p className="page-note">
        {counted(count, "metric")}
        {domain.domains.length > 0 &&
          ` in ${counted(domain.domains.length, "group")}`}
      </p>
      {domain.items.length > 0 && (
        <ul className="mt-5">
          {byTier(domain.items).map((metric) => (
            <MetricRow
              key={`${metric.dataset}/${metric.name}`}
              metric={metric}
            />
          ))}
        </ul>
      )}
      <div className="mt-5 gap-x-10 lg:columns-2">
        {domain.domains.map((inner) => (
          <section key={inner.key} className="mb-7 min-w-0 break-inside-avoid">
            <h2 className="section-title flex items-baseline gap-2 border-b border-border pb-1.5">
              {inner.label}
              <span className="text-meta font-normal text-ink-muted">
                {allMetrics(inner).length}
              </span>
            </h2>
            <GroupRows domain={inner} />
          </section>
        ))}
      </div>
    </>
  );
}

/** The catalog: every area and its metrics, then the reference lists. The person's own home is at `/`. */
export default function CatalogHome() {
  const { area } = useSearch({ strict: false });
  const catalog = useQuery(treeQuery);
  if (catalog.data === undefined)
    return catalog.error === null ? (
      <Loading what="the catalog" />
    ) : (
      <ErrorState error={catalog.error} />
    );
  const tree = catalog.data;
  const domain = allDomains(nestedDomains(tree.domains)).find(
    (each) => folderOf(each) === area,
  );
  return (
    <>
      {area === undefined ? (
        <Overview tree={tree} />
      ) : domain === undefined ? (
        <>
          <Breadcrumbs trail={[catalogCrumb]} />
          <h1 className="page-title">Area not found</h1>
          <p className="page-note">
            This area does not exist, or you cannot see its metrics.
          </p>
          <Link to="/catalog" className="mb-button mt-4">
            View the catalog
          </Link>
        </>
      ) : (
        <Area domain={domain} />
      )}
      {tree.truncated && (
        <p className="mt-2 text-ink-muted">
          Not everything is listed here. Use search to find the rest.
        </p>
      )}
    </>
  );
}
