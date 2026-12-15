import { useQuery } from "@tanstack/react-query";
import { ResourceMeta } from "../../shell/resource-meta";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ApiError } from "../../api/client";
import {
  Breadcrumbs,
  catalogCrumb,
  DetailColumns,
  Section,
  ReadableName,
  TechnicalName,
} from "../../shell/page";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { folderPath } from "../metrics";
import { useRecordVisit } from "../../home/record-visit";
import { fieldType, sentence } from "../../shell/text";
import { treeQuery, type Tree } from "../../api/catalog";
import { Markdown } from "../markdown/markdown";
import {
  labelOf,
  lookup,
  mentions,
  otherNames,
  sections,
  termQuery,
  title,
  type Term,
} from "./data";

const TRAIL = [
  catalogCrumb,
  { label: "Terms", link: { to: "/catalog/terms" } },
] as const;

export default function TermPage() {
  const { name } = getRouteApi("/shell/tree/catalog/terms/$name").useParams();
  const term = useQuery(termQuery(name));
  const catalog = useQuery(treeQuery);
  useRecordVisit("term", term.data?.name, term.isSuccess);
  if (term.error instanceof ApiError && term.error.status === 404)
    return (
      <>
        <Breadcrumbs trail={TRAIL} />
        <h1 className="page-title">Term not found</h1>
        <p className="page-note">
          This term does not exist, or you do not have access to it.
        </p>
        <Link to="/catalog/terms" className="mb-button mt-4">
          View all terms
        </Link>
      </>
    );
  if (term.error || catalog.error)
    return <ErrorState error={term.error ?? catalog.error} />;
  if (term.isPending || catalog.isPending) return <Loading what="the term" />;
  return <TermContent term={term.data} catalog={catalog.data} />;
}

export function TermContent({ term, catalog }: { term: Term; catalog: Tree }) {
  const parts = sections(term.definition);
  const facts = catalog.terms.find((entry) => entry.id === term.id);
  const aliases = otherNames(term);
  const confused = catalog.terms.filter(
    (other) =>
      other.id !== term.id && mentions(parts["Not the same as"] ?? "", other),
  );
  const metrics = catalog.domains
    .flatMap(({ metrics }) => metrics)
    .filter((metric) =>
      term.related_metrics.some(
        (related) => related.id === `metric:${metric.dataset}.${metric.name}`,
      ),
    );
  const resolve = lookup(catalog);
  const label = labelOf(catalog);
  const field = term.kind === "dimension";
  return (
    <>
      <Breadcrumbs trail={TRAIL} />
      <h1 className="page-title">{title(term)}</h1>
      <ResourceMeta kind="term" target={term.name} label={title(term)} />
      {aliases.length > 0 && (
        <p data-term-aliases className="page-note">
          Also called {aliases.join(", ")}
        </p>
      )}
      <DetailColumns
        sideLabel="Details"
        main={
          <>
            {!field ? (
              term.definition ? (
                <div className="max-w-(--measure)">
                  <Markdown
                    text={term.definition}
                    lookup={resolve}
                    label={label}
                  />
                </div>
              ) : (
                <EmptyState title="No definition yet">
                  Add a definition to this term through a pull request.
                </EmptyState>
              )
            ) : (
              ["Definition", "Values", "Not the same as"]
                .filter((heading) => heading === "Definition" || parts[heading])
                .map((heading) => (
                  <Section key={heading} title={heading}>
                    <div className="max-w-(--measure)">
                      <Markdown
                        text={parts[heading] || "No definition yet."}
                        lookup={resolve}
                        label={label}
                      />
                    </div>
                  </Section>
                ))
            )}
            <Section
              title={field ? "Metrics using this field" : "Related metrics"}
            >
              {metrics.length === 0 ? (
                <p className="text-ink-muted">
                  {field
                    ? "No metrics use this field."
                    : "No metrics are linked to this term."}
                </p>
              ) : (
                <ul className="space-y-1">
                  {metrics.map((metric) => (
                    <li key={`${metric.dataset}.${metric.name}`}>
                      <Link
                        to="/catalog/metrics/$dataset/$metric"
                        params={{
                          dataset: metric.dataset,
                          metric: metric.name,
                        }}
                        className="link"
                      >
                        {metric.label ?? sentence(metric.name)}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            {field && confused.length > 0 && (
              <Section title="Often confused with">
                <ul className="space-y-1">
                  {confused.map((other) => (
                    <li key={other.id}>
                      <Link
                        to="/catalog/terms/$name"
                        params={{ name: other.id }}
                        className="link"
                      >
                        {title(other)}
                      </Link>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
          </>
        }
        side={
          <dl className="facts">
            <div>
              <dt>Kind</dt>
              <dd>{field ? "Data field" : "Business term"}</dd>
            </div>
            {term.domain && (
              <div>
                <dt>Listed under</dt>
                <dd>
                  <Link
                    to="/catalog/terms"
                    search={{ area: term.domain }}
                    className="link"
                  >
                    {folderPath(term.domain)}
                  </Link>
                </dd>
              </div>
            )}
            {field && (
              <div>
                <dt>Data type</dt>
                <dd>{facts?.type ? fieldType(facts.type) : "Not specified"}</dd>
              </div>
            )}
            {field && facts !== undefined && facts.diagrams.length > 0 && (
              <div>
                <dt>Datasets</dt>
                <dd>
                  <ul className="space-y-1">
                    {facts.diagrams.map((dataset) => (
                      <li key={dataset.id}>
                        <Link
                          to="/catalog/datasets/$name"
                          params={{ name: dataset.name }}
                          className="link"
                        >
                          {dataset.label ?? sentence(dataset.name)}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
            {field && (
              <div>
                <dt>Lineage</dt>
                <dd>
                  <Link
                    to="/catalog/lineage/$node"
                    params={{ node: term.id }}
                    search={{ up: 3, down: 0, level: "columns" }}
                    className="link"
                  >
                    View lineage
                  </Link>
                </dd>
              </div>
            )}
            {facts?.model && (
              <div>
                <dt>Table</dt>
                <dd>
                  <Link
                    to="/catalog/lineage/$node"
                    params={{ node: facts.model.id }}
                    className="link"
                  >
                    <ReadableName value={facts.model.name} />
                  </Link>
                </dd>
              </div>
            )}
            <div>
              <dt>{field ? "Field name" : "File"}</dt>
              <dd className="text-ink-secondary">
                <TechnicalName
                  value={facts?.defined_in ?? (field ? term.name : "Unknown")}
                />
              </dd>
            </div>
          </dl>
        }
      />
    </>
  );
}
