import { useQuery } from "@tanstack/react-query";
import { ResourceMeta } from "../../shell/resource-meta";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  Breadcrumbs,
  catalogCrumb,
  ReadableName,
  TechnicalName,
} from "../../shell/page";
import { ErrorState, EmptyState, Loading } from "../../shell/states";
import { useRecordVisit } from "../../home/record-visit";
import { fieldType, readable, sentence } from "../../shell/text";
import { byTier } from "../../shell/tree";
import { nestedDomains } from "../folders";
import { treeQuery, type Tree } from "../../api/catalog";
import { DataFreshnessDetails } from "../data-freshness";
import { words } from "../formula/formula";
import { Markdown } from "../markdown/markdown";
import { linked, operands } from "../metric/queries";
import { datasetQuery, traceQuery, type Dataset, type Model } from "./queries";
import { FieldName } from "./field-name";
import { rowsFor } from "./layout";
import { useEffect, useRef, useState } from "react";
import "./diagram.css";
import { DataGroup, DataRow, DataTable } from "../../shell/data-table";
import { PolicyTags } from "../../shell/policy-tags";
import { LINK_CARD_TARGET, LinkCard } from "../../shell/link-card";
import { QuestionsSection } from "../../questions/questions-section";
import { AccessTab, DatasetTabs, FieldsTab, useDatasetTab } from "./tabs";
import { QualityTab } from "../quality";
import {
  Diagram,
  JoinsTable,
  Legend,
  TableList,
  modelLineage,
  type Select,
} from "./diagram";
import { ShortText } from "../short-text";

const route = getRouteApi("/shell/tree/catalog/datasets/$name");
const fieldId = (model: Model, name: string) =>
  `dimension:${model.name}.${name}`;
const columnLineage = { up: 3, down: 0, level: "columns" } as const;

function Origin({ node }: { node: string }) {
  const origin = useQuery(traceQuery(node));
  if (origin.isPending) return <Loading what="upstream fields" />;
  if (origin.isError)
    return (
      <span className="text-ink-muted">Could not load upstream fields.</span>
    );
  const nodes = origin.data.nodes
    .flatMap((node) => (node.kind === "group" ? node.members : [node]))
    .filter((node) => node.id !== origin.data.node);
  return (
    <>
      {nodes.length === 0
        ? "No visible upstream fields"
        : nodes.map((node) => (
            <Link
              key={node.id}
              to="/catalog/lineage/$node"
              params={{ node: node.id }}
              search={
                ["model", "dbt_model", "raw_table"].includes(node.node_kind)
                  ? modelLineage
                  : columnLineage
              }
              className="link block"
            >
              <ReadableName
                value={`${node.table ? `${node.table.name}.` : ""}${node.name}`}
              />
            </Link>
          ))}
      {origin.data.truncated && "Open column lineage to explore more sources."}
    </>
  );
}

function FieldSource({ node, name }: { node: string; name: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1">
      <Link
        to="/catalog/lineage/$node"
        params={{ node }}
        search={columnLineage}
        className="link"
        aria-label={`Column lineage for ${name}`}
      >
        Column lineage
      </Link>
      <details
        onToggle={(event) => {
          setOpen(event.currentTarget.open);
        }}
      >
        <summary className="cursor-pointer text-meta text-ink-secondary">
          Upstream fields
        </summary>
        {open && <Origin node={node} />}
      </details>
    </div>
  );
}
/**
 * A dataset's metrics by their domains, most important first. A dataset inside
 * one area drops that area's name from the headings; a metric the tree does not
 * list goes last, and a single group needs no heading.
 */
function metricGroups(tree: Tree, dataset: Dataset) {
  const walk = (
    domain: ReturnType<typeof nestedDomains>[number],
    prefix: string[],
  ): { label: string; names: string[] }[] => [
    ...(domain.items.length === 0
      ? []
      : [
          {
            label: [...prefix, domain.label].join(" · "),
            names: byTier(domain.items).map((metric) => metric.name),
          },
        ]),
    ...domain.domains.flatMap((inner) =>
      walk(inner, [...prefix, domain.label]),
    ),
  ];
  const top = nestedDomains(
    tree.domains
      .map((domain) => ({
        ...domain,
        metrics: domain.metrics.filter(
          (metric) => metric.dataset === dataset.name,
        ),
      }))
      .filter((domain) => domain.metrics.length > 0),
  );
  const [only] = top;
  const named =
    top.length === 1 && only !== undefined
      ? [
          ...(only.items.length === 0
            ? []
            : [
                {
                  label: only.label,
                  names: byTier(only.items).map((metric) => metric.name),
                },
              ]),
          ...only.domains.flatMap((inner) => walk(inner, [])),
        ]
      : top.flatMap((domain) => walk(domain, []));
  const listed = new Set(named.flatMap(({ names }) => names));
  const groups = [
    ...named.map(({ label, names }) => ({
      label,
      metrics: names.flatMap((name) =>
        dataset.metrics.filter((metric) => metric.name === name),
      ),
    })),
    {
      label: "Other",
      metrics: dataset.metrics.filter((metric) => !listed.has(metric.name)),
    },
  ].filter(({ metrics }) => metrics.length > 0);
  return groups.length === 1
    ? groups.map((group) => ({ ...group, label: "" }))
    : groups;
}

/** A table's fields: its keys, then one group per kind of value. */
const FIELD_HEAD = [
  "Field",
  { label: "Type", className: "field-type" },
  "Source",
];

function fieldGroups(model: Model) {
  const groups = new Map<string, Model["fields"]>();
  for (const kind of ["Keys", "Date", "Text", "Yes/no", "Number"])
    groups.set(kind, []);
  for (const field of model.fields) {
    const kind = field.primary_key
      ? "Keys"
      : fieldType(field.type ?? "unknown");
    groups.set(kind, [...(groups.get(kind) ?? []), field]);
  }
  return [...groups]
    .filter(([, fields]) => fields.length > 0)
    .map(([label, fields]) => ({ label, fields }));
}

function Content({ dataset }: { dataset: Dataset }) {
  const { table } = route.useSearch();
  const navigate = route.useNavigate();
  const selected = dataset.models.find((model) => model.name === table);
  const selectedCard = useRef<HTMLElement | null>(null);
  const fieldList = useRef<HTMLElement | null>(null);
  const shared = useRef(true);
  const tab = useDatasetTab();
  const tree = useQuery(treeQuery);
  // A shared link opens with its table in view; a click scrolls to the field list instead.
  useEffect(() => {
    if (!tree.isSuccess || !shared.current) return;
    shared.current = false;
    selectedCard.current?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [tree.isSuccess]);
  if (tree.isError) return <ErrorState error={tree.error} />;
  if (tree.isPending) return <Loading what="the dataset" />;
  const select: Select = (name, header) => {
    shared.current = false;
    void navigate({
      search: (previous) => ({
        ...previous,
        table: previous.table === name ? undefined : name,
      }),
      resetScroll: false,
    }).then(() => {
      header.focus({ preventScroll: true });
      fieldList.current?.scrollIntoView({ block: "nearest" });
    });
  };
  const terms = new Set(tree.data.terms.map((term) => term.id));
  // The description reads as the metric card's documentation does: the same
  // safe markdown, with [[metric]] naming a metric of this dataset.
  const resolve = operands(tree.data, dataset.name);
  const labels = new Map(
    tree.data.domains
      .flatMap((domain) => domain.metrics)
      .filter((metric) => metric.dataset === dataset.name)
      .map((metric) => [metric.name, metric.label]),
  );
  const truncated = dataset.truncated && (
    <p role="status" className="text-ink-muted">
      Not everything in this dataset is listed here. Some tables, fields, joins
      or metrics are left out.
    </p>
  );
  const termLink = (model: Model, name: string) =>
    terms.has(fieldId(model, name)) && (
      <Link
        to="/catalog/terms/$name"
        params={{ name: fieldId(model, name) }}
        className="link"
      >
        Term
      </Link>
    );
  return (
    <div className="dataset space-y-7">
      <header>
        <Breadcrumbs trail={[catalogCrumb]} />
        <h1 className="page-title">
          {dataset.label ?? sentence(dataset.name)}
        </h1>
        <p className="page-note">
          Dataset
          {dataset.from_template && " · From template"}
        </p>
        <ResourceMeta
          kind="dataset"
          target={dataset.name}
          label={dataset.label ?? sentence(dataset.name)}
        />
        <Link to="/catalog/models" className="link mt-2 inline-block">
          Browse dbt models
        </Link>
        {dataset.description?.trim() && (
          <div
            data-dataset-description
            className="mt-3 max-w-(--measure) text-ink-secondary"
          >
            <Markdown
              text={dataset.description}
              lookup={(key) => linked(resolve(key))}
              label={(key) => resolve(key)?.label}
            />
          </div>
        )}
      </header>
      <DatasetTabs name={dataset.name} tab={tab} />
      {tab === "fields" && (
        <>
          {truncated}
          <FieldsTab dataset={dataset} labels={labels} />
        </>
      )}
      {tab === "access" && <AccessTab dataset={dataset} />}
      {tab === "quality" && (
        <QualityTab kind="dataset" resourceKey={dataset.name} />
      )}
      {tab === "overview" && (
        <>
          <DataFreshnessDetails freshness={dataset.data_freshness} />
          {truncated}
          {tree.data.truncated && (
            <p role="status" className="text-ink-muted">
              Some term links may be missing, because the catalog list is cut
              short.
            </p>
          )}
          {dataset.models.length === 0 ? (
            <EmptyState title="No tables">
              Add tables to this dataset through a pull request.
            </EmptyState>
          ) : (
            <section aria-labelledby="dataset-tables" className="space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h2 id="dataset-tables" className="section-title">
                  Tables and joins
                </h2>
                <Legend dataset={dataset} />
              </div>
              <p className="text-ink-muted">
                {dataset.models.length}{" "}
                {dataset.models.length === 1 ? "table" : "tables"}. Select a
                table to see all its fields below.
              </p>
              <Diagram
                dataset={dataset}
                selected={selected?.name}
                select={select}
                selectedCard={selectedCard}
                termLink={termLink}
              />
              <TableList
                dataset={dataset}
                selected={selected?.name}
                select={select}
              />
              {selected && (
                <section
                  ref={fieldList}
                  aria-labelledby="dataset-selected"
                  className="selected-fields"
                >
                  <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4">
                    <h2
                      id="dataset-selected"
                      data-selected
                      className="section-title"
                    >
                      {selected.label ?? readable(selected.name)} fields{" "}
                      <span className="text-meta font-normal text-ink-muted">
                        {rowsFor(selected, dataset.relationships, true).length}
                      </span>
                    </h2>
                    <Link
                      className="link"
                      to="/catalog/lineage/$node"
                      params={{ node: selected.id }}
                      search={modelLineage}
                    >
                      Model lineage
                    </Link>
                  </div>
                  {selected.summary && (
                    <p className="mb-3 max-w-(--measure) text-ink-secondary">
                      <ShortText text={selected.summary} />
                    </p>
                  )}
                  <DataTable
                    label={`${selected.label ?? readable(selected.name)} fields`}
                    head={FIELD_HEAD}
                    grouped
                  >
                    {fieldGroups(selected).map(({ label, fields }) => (
                      <DataGroup key={label} label={label}>
                        {fields.map((field) => (
                          <DataRow
                            key={field.name}
                            cells={[
                              <span key="field">
                                <FieldName
                                  dataset={dataset}
                                  model={selected}
                                  field={field}
                                />
                                <span className="field-notes">
                                  <TechnicalName value={field.name} />
                                  {field.primary_key && (
                                    <span>Primary key</span>
                                  )}
                                  {termLink(selected, field.name)}
                                  {field.hidden && <span>Hidden</span>}
                                  <PolicyTags
                                    tags={field.policy_tags}
                                    fallback={field.policy_tags_fallback}
                                    unfit={field.policy_tags_unfit}
                                    lineage={field.policy_tags_lineage_untagged}
                                    compact
                                  />
                                </span>
                              </span>,
                              fieldType(field.type ?? "unknown"),
                              field.hidden ? null : (
                                <FieldSource
                                  key={fieldId(selected, field.name)}
                                  node={fieldId(selected, field.name)}
                                  name={field.label ?? sentence(field.name)}
                                />
                              ),
                            ]}
                          />
                        ))}
                      </DataGroup>
                    ))}
                  </DataTable>
                </section>
              )}
              <JoinsTable dataset={dataset} />
            </section>
          )}
          <section>
            <h2 className="section-title mb-1">Metrics</h2>
            {dataset.metrics.length === 0 ? (
              <p className="text-ink-muted">This dataset has no metrics.</p>
            ) : (
              metricGroups(tree.data, dataset).map((group) => (
                <section key={group.label} className="mt-5 first-of-type:mt-3">
                  {group.label !== "" && (
                    <h3 className="flex items-baseline gap-2 border-b border-border pb-1.5 font-medium">
                      {group.label}
                      <span className="text-meta font-normal text-ink-muted">
                        {group.metrics.length}
                      </span>
                    </h3>
                  )}
                  <ul className="divide-y divide-border">
                    {group.metrics.map((metric) => {
                      return (
                        <LinkCard
                          as="li"
                          key={metric.id}
                          className="-mx-2 grid gap-x-6 gap-y-0.5 px-2 py-2 md:grid-cols-[18rem_minmax(0,1fr)]"
                        >
                          <Link
                            to="/catalog/metrics/$dataset/$metric"
                            params={{
                              dataset: dataset.name,
                              metric: metric.name,
                            }}
                            className={`metric-link row-link min-w-0 break-words ${LINK_CARD_TARGET}`}
                          >
                            {labels.get(metric.name) ??
                              sentence(words(metric.name))}
                          </Link>
                          <div className="max-w-(--measure)">
                            <p className="text-ink-secondary">
                              <ShortText text={metric.summary} />
                            </p>
                            {metric.aliases.length > 0 && (
                              <p className="mt-0.5 text-meta text-ink-muted">
                                Also called {metric.aliases.join(", ")}
                              </p>
                            )}
                          </div>
                        </LinkCard>
                      );
                    })}
                  </ul>
                </section>
              ))
            )}
          </section>
          <QuestionsSection
            kind="dataset"
            target={dataset.name}
            label={dataset.label ?? sentence(dataset.name)}
          />
        </>
      )}
    </div>
  );
}
export default function DatasetDiagram() {
  const { name } = route.useParams();
  const dataset = useQuery(datasetQuery(name));
  useRecordVisit("dataset", dataset.data?.name, dataset.isSuccess);
  if (dataset.isPending) return <Loading what="the dataset" />;
  if (dataset.isError) return <ErrorState error={dataset.error} />;
  return <Content key={name} dataset={dataset.data} />;
}
