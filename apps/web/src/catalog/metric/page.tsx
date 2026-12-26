import { parseFormat } from "@metrics-book/charts";
import { KindLink } from "../../shell/ui";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Fragment, lazy, Suspense, useState } from "react";
import { ApiError } from "../../api/client";
import {
  Breadcrumbs,
  catalogCrumb,
  CopyValue,
  DetailColumns,
  Section,
  TechnicalName,
} from "../../shell/page";
import { Explained } from "../../shell/explained";
import { breakdownMeaning } from "../breakdown-meaning";
import { ErrorState, Loading } from "../../shell/states";
import { readable, sentence } from "../../shell/text";
import { treeQuery, type Tree } from "../../api/catalog";
import {
  DataFreshnessDetails,
  dataThrough,
  hasUnrecordedLoad,
  isKnownLate,
  isPartial,
  Timestamp,
} from "../data-freshness";
import { Formula, arithmetic, words } from "../formula/formula";
import { Markdown } from "../markdown/markdown";
import {
  isTemplateLibraryId,
  metricParams,
  qualifiedMetricName,
} from "./identity";
import { QualityTab } from "../quality";
import { QuestionsSection } from "../../questions/questions-section";
import { MetricHeader } from "./header";
import { LineageBoundary } from "./lineage-boundary";
import { OwnerFact, useHasBusinessOwner, useUnlisted } from "./owner-fact";
import { Completeness, MetricSection, MovesWith, ReadItBy } from "./sections";
import { linked, metricQuery, operands, type Metric } from "./queries";
import { utcDateTime } from "../../shell/dates";
import { Fact, SideGroup } from "../../shell/facts";
import { ageOf, allFrozen } from "../../pages/freshness";
import { NotVisible } from "../../pages/blocks/guide/value";
import { PolicyTags, PolicyTagsNotes } from "../../shell/policy-tags";
import { BudgetOwner, ExplainedIn, TestsFact } from "./side-facts";
import {
  builtFromPreview,
  changesPreview,
  decisionsPreview,
  Fold,
  movesPreview,
  relatedPreview,
  SideFold,
  whyPreview,
} from "./folds";
import { TreeFormula } from "./tree-formula";
import { useRecordVisit } from "../../home/record-visit";

import "./definition.css";

const LineageEmbed = lazy(() => import("../lineage/embed"));

/**
 * A number format as a reader thinks of it; the raw pattern means nothing to
 * them. A format whose sections name a status shows chips; one with
 * conditions alone shows labels (docs/specs/2026-12-09-conditional-formats.md).
 */
export function formatName(format: string | null) {
  if (format === null) return null;
  const parsed = parseFormat(format);
  if (parsed.ok && parsed.sections.some((each) => each.status !== null))
    return "Status";
  if (parsed.ok && parsed.conditional) return "Labels";
  if (format.includes("%")) return "Percentage";
  if (/[$€£]/u.test(format)) return "Currency";
  return "Number";
}

/** Made from, Used in and Mentioned in; a metric that is used is not listed again as mentioned. */
function relatedLists(metric: Metric) {
  return [
    ["Made from", metric.built_from],
    ["Used in", metric.used_by],
    [
      "Mentioned in",
      {
        ...metric.mentioned_by,
        anchors: metric.mentioned_by.anchors.filter(
          (mention) =>
            !metric.used_by.anchors.some((use) => use.id === mention.id),
        ),
      },
    ],
  ] as const;
}

/** The chain from dataset to source, then the lineage graph, mounted on first open and kept mounted after. */
function BuiltFromFold({
  metric,
  dataset,
  datasetLabel,
  graph,
}: {
  metric: Metric;
  dataset: string;
  datasetLabel: string;
  /** A hidden metric has no lineage of its own to draw. */
  graph: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Fold
      title="Built from"
      preview={builtFromPreview(datasetLabel, metric.lineage_summary.marts)}
      onOpenChange={(isOpen) => {
        // Latch: closing the fold keeps the graph mounted, so reopening is instant.
        if (isOpen) setOpen(true);
      }}
    >
      <section aria-label="Built from">
        <ol className="def-chain" aria-label="From dataset to source">
          <li>
            <span className="def-step">
              <small>Dataset</small>
              <Link
                to="/catalog/datasets/$name"
                params={{ name: dataset }}
                className="link"
              >
                {datasetLabel}
              </Link>
            </span>
          </li>
          {metric.lineage_summary.marts.map((mart) => (
            <li key={mart.id}>
              <span className="def-step">
                <small>Model</small>
                <Link
                  to="/catalog/lineage/$node"
                  params={{ node: mart.id }}
                  className="link break-words"
                  title={mart.name}
                >
                  {readable(mart.name)}
                </Link>
              </span>
            </li>
          ))}
          {metric.lineage_summary.root_columns.map((column) => (
            <li key={column.id}>
              <span className="def-step">
                <small>Source</small>
                <Link
                  to="/catalog/lineage/$node"
                  params={{ node: column.id }}
                  search={{ up: 3, down: 0, level: "columns" }}
                  className="link break-words"
                  title={column.name}
                >
                  {readable(column.name)}
                </Link>
              </span>
            </li>
          ))}
        </ol>
        {metric.lineage_summary.truncated && (
          <p className="mt-2 text-ink-muted">
            Not all are listed. Open the lineage to see the rest.
          </p>
        )}
      </section>
      {open && graph && (
        <div className="mt-4 space-y-2">
          <LineageBoundary
            key={metric.id}
            fallbackLink={
              <Link
                to="/catalog/lineage/$node"
                params={{ node: metric.id }}
                className="link"
              >
                Open full lineage
              </Link>
            }
          >
            <Suspense fallback={<Loading what="lineage" />}>
              <LineageEmbed node={metric.id} metrics compact />
            </Suspense>
          </LineageBoundary>
        </div>
      )}
    </Fold>
  );
}

/** Made from, Used in and Mentioned in, closed until a reader wants them. */
function RelatedFold({ metric }: { metric: Metric }) {
  const lists = relatedLists(metric);
  return (
    <Fold
      title="Related metrics"
      preview={relatedPreview(
        lists.map(
          ([title, list]) =>
            [title, list.anchors.length, list.truncated] as const,
        ),
      )}
    >
      <div className="grid gap-5 sm:grid-cols-3">
        {lists.map(([title, list]) => (
          <div key={title} className="min-w-0">
            <h3 className="mb-1 text-meta text-ink-muted">{title}</h3>
            <ul className="space-y-1">
              {list.anchors.map((anchor) => (
                <li key={anchor.id}>
                  <Link
                    to="/catalog/metrics/$dataset/$metric"
                    params={metricParams(anchor.id)}
                    className="link"
                  >
                    {anchor.label ?? sentence(words(anchor.name))}
                  </Link>
                </li>
              ))}
            </ul>
            {list.anchors.length === 0 && (
              <p className="text-ink-muted">None</p>
            )}
            {list.truncated && (
              <p className="mt-1 text-ink-muted">
                Not all are listed. Use search to find the rest.
              </p>
            )}
          </div>
        ))}
      </div>
    </Fold>
  );
}

/** The metric's git history, closed: how many changes, and the newest. */
function ChangesFold({ changes }: { changes: NonNullable<Metric["changes"]> }) {
  return (
    <Fold
      title="Changes"
      count={changes.count}
      preview={changesPreview(changes)}
    >
      {changes.latest ? (
        <p data-latest-change>
          <span className="font-medium">{changes.latest.subject}</span>
          <span className="ml-2 text-meta text-ink-muted">
            {utcDateTime(changes.latest.at)}
          </span>
        </p>
      ) : (
        <p className="text-ink-muted">
          {changes.count === 0
            ? "No changes recorded yet."
            : `${String(changes.count)} ${changes.count === 1 ? "change" : "changes"}, the latest not recorded.`}
        </p>
      )}
    </Fold>
  );
}

const SPLIT_BY_SHOWN = 6;

/**
 * Readable split names. The API names a breakdown `model.field`, and the
 * metric's Values block maps each author's name to its field, as the Values
 * picker shows it. A field is named by its first author name; without one, by
 * the field alone, keeping the model when two labels collide: "Channel (Orders)".
 * Only an exact repeat of the full name is dropped. Only a `model.field` value
 * in Values matches an author name; a bare field never matches, so it falls
 * back to the field label.
 */
function splitNames(
  names: string[],
  breakdowns: Record<string, string> = {},
): { text: string; name: string }[] {
  const seen = new Set<string>();
  const entries: {
    label: string;
    model: string;
    authored: boolean;
    name: string;
  }[] = [];
  for (const name of names) {
    const full = name.trim();
    const key = full.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const authored = Object.entries(breakdowns).find(
      ([, field]) => field.trim().toLowerCase() === key,
    )?.[0];
    if (authored !== undefined) {
      const label = sentence(words(authored));
      if (label) {
        entries.push({ label, model: "", authored: true, name });
        continue;
      }
    }
    const dot = full.lastIndexOf(".");
    const label = sentence(words(full.slice(dot + 1).trim()));
    if (!label) continue;
    entries.push({
      label,
      model: dot > 0 ? sentence(words(full.slice(0, dot).trim())) : "",
      authored: false,
      name,
    });
  }
  const count = new Map<string, number>();
  for (const { label } of entries) {
    const key = label.toLowerCase();
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  const out: { text: string; name: string }[] = [];
  const shown = new Set<string>();
  for (const { label, model, authored, name } of entries) {
    const text =
      !authored && (count.get(label.toLowerCase()) ?? 0) > 1 && model
        ? `${label} (${model})`
        : label;
    if (shown.has(text.toLowerCase())) continue;
    shown.add(text.toLowerCase());
    out.push({ text, name });
  }
  return out;
}

/** "Within 24 hours": how stale the data may get before it counts as late. */
function freshnessTarget(hours: number) {
  return `Within ${String(hours)} ${hours === 1 ? "hour" : "hours"}`;
}

/** "2 pages, 4 reports"; a part that is zero is left out, and nothing at all reads "Not on a page yet". */
function usedOnHint(usedOn: {
  pages: number;
  reports: number;
  apps?: readonly unknown[];
}) {
  const part = (count: number, noun: string) =>
    `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
  const apps = usedOn.apps?.length ?? 0;
  const parts = [
    usedOn.pages > 0 ? part(usedOn.pages, "page") : null,
    usedOn.reports > 0 ? part(usedOn.reports, "report") : null,
    apps > 0 ? part(apps, "app") : null,
  ].filter((entry) => entry !== null);
  return parts.length === 0 ? "Not on a page yet" : parts.join(", ");
}

export default function MetricAbout() {
  const route = getRouteApi("/shell/tree/catalog/metrics/$dataset/$metric");
  const { dataset, metric } = route.useParams();
  const { tab } = route.useSearch();
  const detail = useQuery(metricQuery(dataset, metric));
  const catalog = useQuery(treeQuery);
  useRecordVisit(
    "metric",
    detail.data === undefined || isTemplateLibraryId(dataset)
      ? undefined
      : `${dataset}.${detail.data.name}`,
    detail.isSuccess,
  );
  if (detail.error instanceof ApiError && detail.error.status === 404)
    return (
      <>
        <Breadcrumbs trail={[catalogCrumb]} />
        <h1 className="page-title">Metric not found</h1>
        <p className="page-note">
          This metric does not exist, or you do not have access to it.
        </p>
        <Link to="/catalog" className="mb-button mt-4">
          Go to the catalog
        </Link>
      </>
    );
  if (detail.error || catalog.error)
    return <ErrorState error={detail.error ?? catalog.error} />;
  if (detail.isPending) return <Loading what="the metric" />;
  const datasetLabel = catalog.data?.datasets.find(
    (entry) => entry.name === dataset,
  )?.label;
  // The header and tabs stay while the rest of the page loads.
  if (tab === "quality" && !isTemplateLibraryId(dataset))
    return (
      <>
        <MetricHeader
          metric={detail.data}
          dataset={dataset}
          datasetLabel={datasetLabel ?? dataset}
          active="quality"
        />
        <QualityTab
          kind="metric"
          resourceKey={qualifiedMetricName(dataset, detail.data.name)}
        />
      </>
    );
  if (catalog.isPending)
    return (
      <>
        <MetricHeader
          metric={detail.data}
          dataset={dataset}
          datasetLabel={dataset}
          active="about"
        />
        <Loading what="the sections" />
      </>
    );
  return (
    <MetricContent metric={detail.data} tree={catalog.data} dataset={dataset} />
  );
}

function MetricContent({
  metric,
  tree,
  dataset,
}: {
  metric: Metric;
  tree: Tree;
  dataset: string;
}) {
  const resolve = operands(tree, dataset, metric);
  const label = (key: string) => resolve(key)?.label;
  const markdown = (text: string) => (
    <Markdown
      text={text}
      lookup={(key) => linked(resolve(key))}
      label={label}
    />
  );
  const hasBusinessOwner = useHasBusinessOwner(
    qualifiedMetricName(dataset, metric.name),
    metric.demo_business_owner,
  );
  const unlisted = useUnlisted(qualifiedMetricName(dataset, metric.name));
  const tag = (name: string) =>
    metric.tags
      .find((tag) => tag.startsWith(`${name}:`))
      ?.slice(name.length + 1);
  const query = `mb query --dataset ${dataset} --aql 'explore { measures { ${metric.name} } }'`;
  const direction = tag("direction");
  const tier = tag("tier");
  const importance = tag("importance");
  const format = formatName(metric.format);
  const readBy = metric.documentation?.["Read it by"]?.trim();
  const shortName = metric.documentation?.["Short name"]?.trim();
  const alsoCalled = metric.documentation?.["Also called"]?.trim();
  const rollup = tag("rollup");
  const owner = tag("owner");
  const datasetLabel =
    tree.datasets.find((entry) => entry.name === dataset)?.label ?? dataset;
  const splitBy = splitNames(metric.split_by ?? [], metric.values?.breakdowns);
  const splits = (from: number, to?: number) =>
    splitBy.slice(from, to).map(({ text, name }, index) => (
      <Fragment key={name}>
        {index > 0 && ", "}
        <Explained alone meaning={breakdownMeaning(metric, name, text)}>
          {text}
        </Explained>
      </Fragment>
    ));
  const through = dataThrough(metric.data_freshness);
  const unrecorded = metric.data_freshness
    ? hasUnrecordedLoad(metric.data_freshness)
    : false;
  // The known-late wording wins over the unknown-load one.
  const knownLate = isKnownLate(
    metric.data_freshness,
    metric.freshness_target_hours,
  );
  // Late as the API measures it: known late, or an input with neither a load nor
  // a check on record.
  const stale =
    metric.freshness_target_hours !== undefined && (unrecorded || knownLate);
  const partial = metric.data_freshness
    ? isPartial(metric.data_freshness)
    : false;
  const dated =
    metric.data_freshness && ageOf(metric.data_freshness.inputs) !== "load"
      ? "loaded or checked"
      : "loaded";
  // The line names the target only on whole evidence, or when it is late.
  const targetOnLine =
    metric.freshness_target_hours !== undefined && (!partial || stale);
  return (
    <>
      <MetricHeader
        metric={metric}
        dataset={dataset}
        datasetLabel={datasetLabel}
        active="about"
      />
      <DetailColumns
        sideLabel="Details"
        main={
          <>
            {stale && (
              <p
                role="status"
                className="mb-4 rounded-card border border-warning bg-warning-soft px-4 py-2 text-ink"
              >
                {!through ? (
                  "Data may be late. No input has a recorded load time."
                ) : knownLate ? (
                  <>
                    Data is late. {partial ? "Known data runs" : "It runs"}{" "}
                    through <Timestamp value={through} short /> UTC, past the{" "}
                    {String(metric.freshness_target_hours)}-hour freshness
                    target.
                  </>
                ) : (
                  <>
                    Data may be late. An input has no recorded load time; known
                    data runs through <Timestamp value={through} short /> UTC.
                  </>
                )}
              </p>
            )}
            <Section title="What it measures">
              <div className="max-w-(--measure)">
                {metric.definition ? (
                  markdown(metric.definition)
                ) : (
                  <p className="text-ink-muted">Not written yet.</p>
                )}
              </div>
            </Section>
            <div className="grid min-w-0 gap-6 md:grid-cols-2">
              <MetricSection
                name="When to use"
                metric={metric}
                markdown={markdown}
                heading="h2"
              />
              <MetricSection
                name="Not the same as"
                metric={metric}
                markdown={markdown}
                heading="h2"
              />
            </div>
            <MetricSection
              name="Caveats"
              metric={metric}
              markdown={markdown}
              heading="h2"
              tone="caveat"
            />
            <Section title="How it is computed">
              <div className="space-y-3">
                {metric.definition_hidden === true ? (
                  <dl className="facts" data-definition-hidden>
                    <Fact name="Formula" source="git">
                      <NotVisible size="line" />
                    </Fact>
                    <Fact name="AQL" source="git">
                      <NotVisible size="line" />
                    </Fact>
                  </dl>
                ) : metric.tree_edges?.length ? (
                  <>
                    <TreeFormula metric={metric} edges={metric.tree_edges} />
                    {metric.formula && arithmetic(metric.formula) === null && (
                      <div className="max-w-(--measure)">
                        {markdown(metric.formula)}
                      </div>
                    )}
                  </>
                ) : (
                  metric.formula && (
                    <div className="max-w-(--measure)">
                      {markdown(metric.formula)}
                    </div>
                  )
                )}
                {metric.definition_hidden === true ? null : metric.aql ? (
                  <>
                    {/[^\w.\s]/u.test(metric.aql) && (
                      <Formula aql={metric.aql} resolve={resolve} />
                    )}
                    <CopyValue label="AQL expression" value={metric.aql} />
                  </>
                ) : (
                  <p className="text-ink-muted">
                    No AQL expression is available.
                  </p>
                )}
              </div>
            </Section>
            <div
              className="folds"
              aria-label="More about this metric"
              role="group"
            >
              <h2 className="sr-only">More about this metric</h2>
              <Fold title="Why it matters" preview={whyPreview(metric, label)}>
                <div className="grid min-w-0 gap-6 md:grid-cols-2">
                  <MetricSection
                    name="Why it matters"
                    metric={metric}
                    markdown={markdown}
                  />
                  <MetricSection
                    name="Not for"
                    metric={metric}
                    markdown={markdown}
                  />
                </div>
              </Fold>
              <Fold
                title="Decisions it drives"
                preview={decisionsPreview(metric, label)}
              >
                <div className="grid min-w-0 gap-6 md:grid-cols-2">
                  <MetricSection
                    name="Decisions"
                    metric={metric}
                    markdown={markdown}
                  />
                  <MetricSection
                    name="When it moves"
                    metric={metric}
                    markdown={markdown}
                  />
                </div>
              </Fold>
              <Fold
                title="Moves with"
                count={metric.moves_with?.length}
                preview={movesPreview(metric)}
              >
                <MovesWith metric={metric} markdown={markdown} untitled />
              </Fold>
              <BuiltFromFold
                metric={metric}
                dataset={dataset}
                datasetLabel={datasetLabel}
                graph={!unlisted}
              />
              <RelatedFold metric={metric} />
              {metric.changes && <ChangesFold changes={metric.changes} />}
            </div>
            <QuestionsSection
              kind="metric"
              target={qualifiedMetricName(dataset, metric.name)}
              label={metric.label ?? sentence(words(metric.name))}
            />
          </>
        }
        side={
          <>
            <Completeness
              metric={metric}
              facts={{
                // No owner is asked for where none can be assigned.
                businessOwner: unlisted || hasBusinessOwner,
                importance: importance !== undefined,
                tier: tier !== undefined,
                betterWhen: direction !== undefined,
              }}
            />
            <SideGroup title="Trust">
              <Fact name="Catalog published" source="measured">
                {metric.freshness
                  ? utcDateTime(metric.freshness.published_at)
                  : "Not published yet"}
              </Fact>
              {!metric.data_freshness && (
                <Fact name="Data freshness" source="measured">
                  <span className="text-ink-muted">Not recorded yet</span>
                </Fact>
              )}
              {metric.data_freshness && (
                <Fact name="Data freshness" source="measured">
                  <p>
                    {through ? (
                      <>
                        {partial ? "Known data through" : "Data through"}{" "}
                        <Timestamp value={through} short /> UTC
                      </>
                    ) : (
                      "Data freshness unavailable"
                    )}
                    {through &&
                      targetOnLine &&
                      (knownLate
                        ? ` \u00b7 ${dated} past the ${String(metric.freshness_target_hours)} h target`
                        : unrecorded
                          ? " \u00b7 an input's load time is unknown"
                          : allFrozen(metric.data_freshness.inputs)
                            ? " \u00b7 every input is frozen"
                            : ` \u00b7 ${dated} within the ${String(metric.freshness_target_hours)} h target`)}
                  </p>
                  <details className="mt-1">
                    <summary className="cursor-pointer text-meta text-ink-secondary">
                      Details
                    </summary>
                    <DataFreshnessDetails
                      freshness={metric.data_freshness}
                      compact
                    />
                  </details>
                </Fact>
              )}
              {metric.trust && (
                <Fact name="Tests" source="measured">
                  <TestsFact trust={metric.trust} />
                </Fact>
              )}
              {/* Its own entry whenever the Data freshness line leaves the target out. */}
              {metric.freshness_target_hours !== undefined &&
                !(through && targetOnLine) && (
                  <Fact name="Freshness target" source="git">
                    {freshnessTarget(metric.freshness_target_hours)}
                  </Fact>
                )}
              {(metric.policy_tags_fallback ||
                (metric.policy_tags_unfit?.length ?? 0) > 0) && (
                <Fact name="Masking" source="git">
                  <span className="flex flex-col gap-1">
                    <PolicyTagsNotes
                      fallback={metric.policy_tags_fallback}
                      unfit={metric.policy_tags_unfit}
                    />
                  </span>
                </Fact>
              )}
            </SideGroup>
            <SideGroup title="Owners">
              {!unlisted && (
                <Fact name="Business owner" source="app">
                  <OwnerFact
                    name={qualifiedMetricName(dataset, metric.name)}
                    sampleOwner={metric.demo_business_owner}
                  />
                </Fact>
              )}
              {metric.technical_owner?.trim() && (
                <Fact name="Technical owner" source="git">
                  {metric.technical_owner}
                </Fact>
              )}
              {owner && (
                <Fact name="Owning team" source="git">
                  {sentence(owner)}
                </Fact>
              )}
              {metric.budget_owner?.trim() && (
                <Fact name="Budget owner" source="app">
                  <BudgetOwner value={metric.budget_owner} />
                </Fact>
              )}
            </SideGroup>
            {(direction ||
              format ||
              rollup ||
              readBy ||
              metric.time_grain ||
              metric.split_by?.length) && (
              <SideGroup title="Reading it">
                {direction && (
                  <Fact name="Better when" source="git">
                    {sentence(words(direction))}
                  </Fact>
                )}
                {format && (
                  <Fact name="Format" source="git">
                    {format}
                  </Fact>
                )}
                {rollup && (
                  <Fact name="Adds up as" source="git">
                    {sentence(rollup)}
                  </Fact>
                )}
                {metric.time_grain && (
                  <Fact name="Time grain" source="git">
                    {sentence(metric.time_grain)}
                  </Fact>
                )}
                {splitBy.length > 0 && (
                  <Fact name="Split by" source="git">
                    {splits(0, SPLIT_BY_SHOWN)}
                    {splitBy.length > SPLIT_BY_SHOWN && (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-meta text-ink-secondary">
                          and {String(splitBy.length - SPLIT_BY_SHOWN)} more
                        </summary>
                        {splits(SPLIT_BY_SHOWN)}
                      </details>
                    )}
                  </Fact>
                )}
                {readBy && (
                  <Fact name="Can also be read by" source="git">
                    <ReadItBy text={readBy} />
                  </Fact>
                )}
              </SideGroup>
            )}
            {/* The list names reports only; the API counts pages in `used_on` but does not name them. */}
            <SideFold
              title="Used on"
              hint={
                metric.used_on
                  ? usedOnHint(metric.used_on)
                  : metric.reports.length === 0
                    ? "Not on a report yet"
                    : `${String(metric.reports.length)} ${metric.reports.length === 1 ? "report" : "reports"}`
              }
            >
              {metric.used_on?.apps && (
                <ul className="mb-1 space-y-1">
                  {metric.used_on.apps.map((app) => (
                    <li key={app.name}>
                      <Link
                        to="/apps/$app/$"
                        params={{ app: app.name, _splat: "" }}
                        className="link break-words"
                      >
                        {app.label}
                      </Link>
                      <span className="ml-2 text-meta text-ink-muted">App</span>
                    </li>
                  ))}
                </ul>
              )}
              {metric.reports.length === 0 ? (
                <p className="text-ink-muted">No reports use this metric.</p>
              ) : (
                <ul className="space-y-1">
                  {metric.reports.map((report) => (
                    <li key={report.id}>
                      <KindLink
                        kind="report"
                        values={{ path: report.name }}
                        className="link break-words"
                        render={(content) => (
                          <Link
                            to="/reports/$"
                            params={{ _splat: report.name }}
                            className="link break-words"
                          >
                            {content}
                          </Link>
                        )}
                      >
                        {report.label ?? report.name}
                      </KindLink>
                      <span className="ml-2 text-meta text-ink-muted">
                        Report
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </SideFold>
            <SideFold title="Details" hint="Name in code, tags, guides">
              <dl className="facts">
                <Fact name="Name in code" source="git">
                  <CopyValue
                    label="Name in code"
                    name="Copy name in code"
                    value={metric.name}
                    showLabel={false}
                  />
                </Fact>
                <Fact name="AML source" source="git">
                  <span className="flex flex-col gap-1">
                    {metric.defined_in ? (
                      <TechnicalName value={metric.defined_in} />
                    ) : (
                      "Not recorded"
                    )}
                    <span className="text-meta text-ink-secondary">
                      Definitions change in git through a reviewed pull request.
                    </span>
                  </span>
                </Fact>
                {shortName && (
                  <Fact name="Short name" source="git">
                    {shortName}
                  </Fact>
                )}
                {alsoCalled && (
                  <Fact name="Also called" source="git">
                    {alsoCalled}
                  </Fact>
                )}
                <Fact name="Dataset" source="git">
                  <Link
                    to="/catalog/datasets/$name"
                    params={{ name: dataset }}
                    className="link"
                  >
                    {datasetLabel}
                  </Link>
                </Fact>
                {metric.time_column && (
                  <Fact name="Time column" source="git">
                    <code>{metric.time_column}</code>
                  </Fact>
                )}
                {tier && (
                  <Fact name="Tier" source="git">
                    {sentence(tier)}
                  </Fact>
                )}
                {importance && (
                  <Fact name="Importance" source="git">
                    {sentence(importance)}
                  </Fact>
                )}
                {metric.tags.length > 0 && (
                  <Fact name="Tags" source="git">
                    <span className="def-tags">
                      {metric.tags.map((entry) => (
                        <code key={entry}>{entry}</code>
                      ))}
                    </span>
                  </Fact>
                )}
                {metric.policy_tags?.length ? (
                  <Fact name="Policy tags" source="git">
                    <PolicyTags
                      tags={metric.policy_tags}
                      unfit={metric.policy_tags_unfit}
                      notes={false}
                    />
                  </Fact>
                ) : null}
                <Fact name="Explained in" source="git">
                  <ExplainedIn explained={metric.explained_in} />
                </Fact>
                {metric.labels?.length ? (
                  <Fact name="Labels" source="git">
                    <span className="def-tags">
                      {metric.labels.map((entry) => (
                        <code key={entry}>{entry}</code>
                      ))}
                    </span>
                  </Fact>
                ) : null}
              </dl>
              <CopyValue
                label="Query from the command line"
                name="Copy query"
                value={query}
              />
              <p className="fact-legend text-meta text-ink-muted">
                <span className="fact-src" data-src="git" /> reviewed in a pull
                request · <span className="fact-src" data-src="app" /> set by a
                person, audited ·{" "}
                <span className="fact-src" data-src="measured" /> measured
              </p>
            </SideFold>
          </>
        }
      />
    </>
  );
}
