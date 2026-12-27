import { Bell } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import { arriveMorph, morphKey } from "../../charts/morph";
import { Breadcrumbs, catalogCrumb } from "../../shell/page";
import { ResourceChips, ResourceMeta } from "../../shell/resource-meta";
import { sentence } from "../../shell/text";
import type { ValuesState } from "../../url-state";
import { words } from "../formula/formula";
import { BudgetTab } from "./budget/tab-link";
import { isTemplateLibraryId, qualifiedMetricName } from "./identity";
import { MetricOwnership } from "./ownership";
import type { Metric } from "./queries";

export function MetricHeader({
  metric,
  dataset,
  datasetLabel,
  active,
  search,
}: {
  metric: Pick<
    Metric,
    | "name"
    | "label"
    | "tags"
    | "from_template"
    | "demo_business_owner"
    | "documentation"
  >;
  dataset: string;
  datasetLabel?: string | null;
  active: "about" | "values" | "quality" | "budget";
  search?: ValuesState;
}) {
  const tier = metric.tags.find((tag) => tag.startsWith("tier:"))?.slice(5);
  const params = { dataset, metric: metric.name };
  const label = metric.label ?? sentence(words(metric.name));
  // What people say aloud; the full name, which says exactly what it is, below.
  const shortName = metric.documentation?.["Short name"]?.trim();
  const title = shortName ? shortName : label;
  const ref = {
    kind: "metric",
    target: `${dataset}.${metric.name}`,
    label,
  } as const;
  const facts = (
    <>
      {tier !== undefined && (
        <span
          className={`rounded-full px-2 text-meta leading-5 ${tier === "north_star" ? "bg-accent-soft font-medium text-accent" : "border border-border text-ink-secondary"}`}
        >
          {sentence(tier)}
        </span>
      )}
      {metric.from_template && (
        <span className="text-meta text-ink-muted">From template</span>
      )}
      {!isTemplateLibraryId(dataset) && <ResourceChips {...ref} />}
    </>
  );
  const key = morphKey(dataset, metric.name);
  const header = useRef<HTMLElement>(null);
  // Opened from its KPI tile: the tile's name moves into this heading.
  useLayoutEffect(() => {
    arriveMorph(key, header.current);
  }, [key]);
  return (
    <header ref={header} data-metric-header={key}>
      <Breadcrumbs
        trail={[
          catalogCrumb,
          {
            label: datasetLabel ?? dataset,
            link: { to: "/catalog/datasets/$name", params: { name: dataset } },
          },
        ]}
      />
      <h1 className="page-title" data-morph="name">
        {title}
      </h1>
      {title !== label && (
        <p className="mt-1 text-meta text-ink-muted">{label}</p>
      )}
      <MetricOwnership
        sampleOwner={metric.demo_business_owner}
        team={metric.tags.find((tag) => tag.startsWith("owner:"))?.slice(6)}
        name={qualifiedMetricName(dataset, metric.name)}
        facts={facts}
        actions={
          !isTemplateLibraryId(dataset) && (
            <ResourceMeta {...ref} chips={false} />
          )
        }
        alert={
          !isTemplateLibraryId(dataset) && (
            <Link
              to="/settings/alerts"
              hash="draft-alert"
              search={{ metric: qualifiedMetricName(dataset, metric.name) }}
              className="mb-button"
              aria-label={`Set up an alert for ${label}`}
            >
              <Bell size={15} strokeWidth={1.75} aria-hidden="true" />
              Set up alert
            </Link>
          )
        }
      />
      <nav aria-label="Metric tabs" className="tabs mt-6">
        <Link
          to="/catalog/metrics/$dataset/$metric"
          params={params}
          search={{ tab: undefined }}
          activeOptions={{ exact: true, explicitUndefined: true }}
          aria-current={active === "about" ? "page" : undefined}
          activeProps={{
            "aria-current": active === "about" ? "page" : undefined,
          }}
          className="tab"
        >
          Overview
        </Link>
        <Link
          to="/catalog/metrics/$dataset/$metric/values"
          params={params}
          search={search}
          activeOptions={{ exact: true }}
          aria-current={active === "values" ? "page" : undefined}
          className="tab"
        >
          Values
        </Link>
        {!isTemplateLibraryId(dataset) && (
          <>
            <Link
              to="/catalog/metrics/$dataset/$metric"
              params={params}
              search={{ tab: "quality" }}
              aria-current={active === "quality" ? "page" : undefined}
              activeProps={{
                "aria-current": active === "quality" ? "page" : undefined,
              }}
              className="tab"
            >
              Quality
            </Link>
            <BudgetTab
              dataset={dataset}
              metric={metric.name}
              current={active === "budget"}
            />
          </>
        )}
      </nav>
    </header>
  );
}
