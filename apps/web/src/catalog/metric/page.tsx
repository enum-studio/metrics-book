import { formatValue, parseFormat } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { Fragment, lazy, Suspense, useState, type ReactNode } from "react";
import { ApiError } from "../../api/client";
import { treeQuery, type Tree } from "../../api/catalog";
import { FailedFigure } from "../../home/figures";
import { useRecordVisit } from "../../home/record-visit";
import { toDay } from "../../pages/ends-apart";
import type { Values } from "../values/queries";
import { ageOf, allFrozen } from "../../pages/freshness";
import { NotVisible } from "../../pages/blocks/guide/value";
import { QuestionsSection } from "../../questions/questions-section";
import { brandQuery } from "../../shell/brand";
import { utcDateTime } from "../../shell/dates";
import { Explained } from "../../shell/explained";
import { Fact } from "../../shell/facts";
import { Breadcrumbs, catalogCrumb, CopyValue } from "../../shell/page";
import { PolicyTags, PolicyTagsNotes } from "../../shell/policy-tags";
import { ErrorState, Loading } from "../../shell/states";
import { readable, sentence } from "../../shell/text";
import { KindLink } from "../../shell/ui";
import { breakdownMeaning } from "../breakdown-meaning";
import {
  DataFreshnessDetails,
  dataThrough,
  hasUnrecordedLoad,
  isKnownLate,
  isPartial,
  Timestamp,
} from "../data-freshness";
import { arithmetic, Formula, words } from "../formula/formula";
import { Markdown } from "../markdown/markdown";
import { QualityTab } from "../quality";
import { periodLabel } from "../values/breakdown";
import { Headline } from "../values/headline";
import {
  amountsOf,
  gapText,
  joinOf,
  stillArriving,
  sumOf,
  type Amounts,
  type Sum,
} from "./adds-up";
import {
  builtFromPreview,
  changesPreview,
  Fold,
  relatedPreview,
} from "./folds";
import { MetricHeader } from "./header";
import {
  isTemplateLibraryId,
  metricParams,
  qualifiedMetricName,
} from "./identity";
import { LineageBoundary } from "./lineage-boundary";
import { useOtherNumbers, useOwnNumber } from "./numbers";
import { OwnerFact, useHasBusinessOwner, useUnlisted } from "./owner-fact";
import {
  linked,
  metricName,
  metricQuery,
  nameFrom,
  operands,
  shortly,
  type Metric,
} from "./queries";
import {
  checkFirst,
  Completeness,
  Points,
  ReadItBy,
  SECTION_TITLES,
  sectionText,
  UseInstead,
  WhenItMoves,
} from "./sections";
import { MetricLink } from "./sheet-link";
import { BudgetOwner, ExplainedIn, TestsFact } from "./side-facts";
import { TreeFormula } from "./tree-formula";

import "./definition.css";

const Trend = lazy(() => import("./trend"));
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
        {lists.map(([title, list]) =>
          list.anchors.length === 0 ? null : (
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
              {list.truncated && (
                <p className="mt-1 text-ink-muted">
                  Not all are listed. Use search to find the rest.
                </p>
              )}
            </div>
          ),
        )}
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

const SPLIT_BY_SHOWN = 3;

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
        <Written metric={detail.data} dataset={dataset} />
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

const tagOf = (metric: Metric, name: string) =>
  metric.tags
    .find((entry) => entry.startsWith(`${name}:`))
    ?.slice(name.length + 1);

/** On the Quality tab: which sections are written, for whoever keeps the metric. */
function Written({ metric, dataset }: { metric: Metric; dataset: string }) {
  const name = qualifiedMetricName(dataset, metric.name);
  const hasBusinessOwner = useHasBusinessOwner(
    name,
    metric.demo_business_owner,
  );
  const unlisted = useUnlisted(name);
  return (
    <Completeness
      metric={metric}
      facts={{
        // No owner is asked for where none can be assigned.
        businessOwner: unlisted || hasBusinessOwner,
        importance: tagOf(metric, "importance") !== undefined,
        tier: tagOf(metric, "tier") !== undefined,
        betterWhen: tagOf(metric, "direction") !== undefined,
      }}
    />
  );
}

/** What late or unknown data the reader must know of before the number. */
function LateNotice({ metric }: { metric: Metric }) {
  const freshness = metric.data_freshness;
  const target = metric.freshness_target_hours;
  const through = dataThrough(freshness);
  // The known-late wording wins over the unknown-load one.
  const knownLate = isKnownLate(freshness, target);
  const late =
    target !== undefined &&
    (knownLate || (freshness !== undefined && hasUnrecordedLoad(freshness)));
  if (!late) return null;
  return (
    <p
      role="status"
      className="mt-6 rounded-card border border-warning bg-warning-soft px-4 py-2 text-ink"
    >
      {!through ? (
        "Data may be late. No input has a recorded load time."
      ) : knownLate ? (
        <>
          Data is late.{" "}
          {freshness && isPartial(freshness) ? "Known data runs" : "It runs"}{" "}
          through <Timestamp value={through} short /> UTC, past the{" "}
          {String(target)}-hour freshness target.
        </>
      ) : (
        <>
          Data may be late. An input has no recorded load time; known data runs
          through <Timestamp value={through} short /> UTC.
        </>
      )}
    </p>
  );
}

/** One line on how fresh the data is, for the closed fold. */
function freshnessPreview(metric: Metric) {
  const freshness = metric.data_freshness;
  const through = dataThrough(freshness);
  if (!freshness) return "Not recorded yet";
  if (!through) return "Data freshness unavailable";
  return (
    <>
      {isPartial(freshness) ? "Known data through" : "Data through"}{" "}
      <Timestamp value={through} short /> UTC
    </>
  );
}

function FreshnessFacts({ metric }: { metric: Metric }) {
  const freshness = metric.data_freshness;
  const target = metric.freshness_target_hours;
  const through = dataThrough(freshness);
  const knownLate = isKnownLate(freshness, target);
  const unrecorded = freshness ? hasUnrecordedLoad(freshness) : false;
  const late = target !== undefined && (unrecorded || knownLate);
  const partial = freshness ? isPartial(freshness) : false;
  const dated =
    freshness && ageOf(freshness.inputs) !== "load"
      ? "loaded or checked"
      : "loaded";
  // The line names the target only on whole evidence, or when it is late.
  const targetOnLine = target !== undefined && (!partial || late);
  return (
    <dl className="facts metric-facts">
      <Fact name="Data freshness" source="measured">
        {freshness ? (
          <>
            <p>
              {freshnessPreview(metric)}
              {through &&
                targetOnLine &&
                (knownLate
                  ? ` \u00b7 ${dated} past the ${String(target)} h target`
                  : unrecorded
                    ? " \u00b7 an input's load time is unknown"
                    : allFrozen(freshness.inputs)
                      ? " \u00b7 every input is frozen"
                      : ` \u00b7 ${dated} within the ${String(target)} h target`)}
            </p>
            <details className="mt-1">
              <summary className="cursor-pointer text-meta text-ink-secondary">
                Details
              </summary>
              <DataFreshnessDetails freshness={freshness} compact />
            </details>
          </>
        ) : (
          <span className="text-ink-muted">Not recorded yet</span>
        )}
      </Fact>
      {/* Its own entry whenever the Data freshness line leaves the target out. */}
      {target !== undefined && !(through && targetOnLine) && (
        <Fact name="Freshness target" source="git">
          {freshnessTarget(target)}
        </Fact>
      )}
      {metric.trust && (
        <Fact name="Tests" source="measured">
          <TestsFact trust={metric.trust} />
        </Fact>
      )}
      <Fact name="Catalog published" source="measured">
        {metric.freshness
          ? utcDateTime(metric.freshness.published_at)
          : "Not published yet"}
      </Fact>
    </dl>
  );
}

/** The metric's equation, with its amounts once they prove it. */
function Equation({
  sum,
  amounts,
  name,
  own,
}: {
  sum: Sum;
  amounts: Amounts | null;
  name: string;
  own: { value: string | null; format: string | null } | undefined;
}) {
  const brand = useQuery(brandQuery).data;
  const drawn = brand === undefined ? null : amounts;
  const result = (text: ReactNode, label: string) => (
    <li className="metric-term">
      <span aria-hidden="true">=</span>
      <span className="sr-only"> is </span>
      <span className="min-w-0">
        {text !== null && <strong className="look-numbers">{text}</strong>}
        <span className="block">{label}</span>
      </span>
    </li>
  );
  const share =
    brand && own ? formatValue(own.value, own.format, brand) : undefined;
  return (
    <ul
      aria-label="How it adds up"
      className="metric-equation"
      data-equation={drawn === null ? "names" : "amounts"}
    >
      {sum.terms.map((term, index) => {
        const amount = drawn?.terms[index];
        const join = joinOf(sum, index);
        return (
          <li
            key={`${term.dataset}.${term.metric}`}
            className="metric-term"
            data-first={join === "" ? "" : undefined}
          >
            <span>{join}</span>
            <span className="min-w-0">
              {amount && brand && (
                <strong className="look-numbers">
                  {formatValue(amount.value, amount.format, brand)}
                </strong>
              )}
              <MetricLink
                dataset={term.dataset}
                metric={term.metric}
                className="link block"
              >
                {term.name}
              </MetricLink>
            </span>
          </li>
        );
      })}
      {drawn !== null && drawn.gap !== undefined && brand
        ? result(
            gapText(drawn.gap, drawn.terms[0]?.format ?? null, brand),
            `${share ?? ""} of the plan`,
          )
        : result(drawn === null ? null : (share ?? null), name)}
    </ul>
  );
}

/** How the number is worked out and what it leaves out, on a quiet ground. */
function HowItAddsUp({
  metric,
  sum,
  amounts,
  own,
  name,
  resolve,
  markdown,
}: {
  metric: Metric;
  sum: Sum | undefined;
  amounts: Amounts | null;
  own: { value: string | null; format: string | null } | undefined;
  name: string;
  resolve: ReturnType<typeof operands>;
  markdown: (text: string) => ReactNode;
}) {
  const hidden = metric.definition_hidden === true;
  const leftOut = sectionText(metric, "Left out");
  const expression = metric.formula ? arithmetic(metric.formula) : null;
  const title = sum === undefined ? "How it is counted" : "How it adds up";
  if (
    !hidden &&
    sum === undefined &&
    !metric.formula &&
    !metric.tree_edges?.length &&
    leftOut === undefined
  )
    return null;
  return (
    <section aria-label={title} className="metric-sum">
      <h2 className="section-title mb-3">{title}</h2>
      {hidden ? (
        <div data-definition-hidden>
          <NotVisible size="line" />
        </div>
      ) : (
        <div className="space-y-4">
          {sum !== undefined ? (
            <Equation sum={sum} amounts={amounts} name={name} own={own} />
          ) : (
            metric.tree_edges !== undefined &&
            metric.tree_edges.length > 0 && (
              <TreeFormula
                metric={{ name: metric.name, label: name }}
                edges={metric.tree_edges}
              />
            )
          )}
          {/* An equation already says a formula that is arithmetic alone. */}
          {metric.formula && !(sum !== undefined && expression !== null) && (
            <div className="max-w-(--measure)">
              {expression === null ? (
                markdown(metric.formula)
              ) : (
                <Formula aql={expression} resolve={shortly(resolve)} />
              )}
            </div>
          )}
        </div>
      )}
      {leftOut !== undefined && (
        <p className="metric-left-out">
          <span className="font-medium text-ink">Left out:</span>{" "}
          {leftOut.replace(/\.$/u, "")}.
        </p>
      )}
    </section>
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
  const brand = useQuery(brandQuery).data;
  const resolve = operands(tree, dataset, metric);
  const label = (key: string) => resolve(key)?.short;
  const markdown = (text: string) => (
    <Markdown
      text={text}
      lookup={(key) => linked(resolve(key))}
      label={label}
    />
  );
  const nameOf = nameFrom(resolve);
  const qualified = qualifiedMetricName(dataset, metric.name);
  const unlisted = useUnlisted(qualified);
  const direction = tagOf(metric, "direction");
  const tier = tagOf(metric, "tier");
  const importance = tagOf(metric, "importance");
  const rollup = tagOf(metric, "rollup");
  const owner = tagOf(metric, "owner");
  const format = formatName(metric.format);
  const name = metricName(metric);
  const alsoCalled = sectionText(metric, "Also called");
  const readBy = sectionText(metric, "Read it by");
  const question = sectionText(metric, "Question");
  const decision = sectionText(metric, "Decision");
  const watchOut = sectionText(metric, "Watch out");
  const datasetLabel =
    tree.datasets.find((entry) => entry.name === dataset)?.label ?? dataset;

  const own = useOwnNumber(metric, dataset);
  const sum = sumOf(metric, (_, key) => resolve(key)?.short);
  const parts = useOtherNumbers(sum?.terms ?? [], own.data, 1);
  const instead = metric.use_instead ?? [];
  const others = useOtherNumbers(instead, own.data, 2);
  const amounts = sum ? amountsOf(sum, own.data, parts) : null;
  const arriving = stillArriving(sum, own.data, parts);
  const [actual, plan] = parts;
  const [actualTerm] = sum?.terms ?? [];
  // Two lines share one axis only when both are read for the same days.
  const sameDays = (answer: Pick<Values, "from" | "to"> | undefined) =>
    answer !== undefined &&
    answer.from === own.data?.from &&
    answer.to === own.data.to;
  const against =
    sum?.share === true &&
    actual &&
    plan &&
    actualTerm &&
    sameDays(actual) &&
    sameDays(plan)
      ? { actual, plan, name: actualTerm.name }
      : undefined;
  const adds = (against ? actual?.format : metric.format) ?? null;

  const splitBy = splitNames(metric.split_by ?? [], metric.values?.breakdowns);
  const splitNamesShown = splitBy.map(({ text }) => text);
  const lists = relatedLists(metric);
  const moves =
    checkFirst(metric) !== undefined || (metric.moves_with ?? []).length > 0;
  return (
    <>
      <MetricHeader
        metric={metric}
        dataset={dataset}
        datasetLabel={datasetLabel}
        active="about"
      />
      <LateNotice metric={metric} />
      {(metric.policy_tags_fallback ||
        (metric.policy_tags_unfit?.length ?? 0) > 0) && (
        <p role="note" className="mt-4 flex flex-col gap-1">
          <span className="text-meta font-medium text-ink">Masking</span>
          <PolicyTagsNotes
            fallback={metric.policy_tags_fallback}
            unfit={metric.policy_tags_unfit}
          />
        </p>
      )}
      <div className="metric-hero" data-number={own.offered ? "" : undefined}>
        <section aria-label="What it measures" className="metric-lead">
          {metric.definition ? (
            markdown(metric.definition)
          ) : (
            <p className="text-ink-muted">Nobody has described it yet.</p>
          )}
        </section>
        {own.offered && (
          <section aria-label="The number now" className="metric-now">
            {own.data === undefined || brand === undefined ? (
              own.error ? (
                <FailedFigure
                  failure={{
                    error: own.error,
                    asking: own.fetchStatus !== "idle",
                    again: () => void own.refetch(),
                  }}
                  label={name}
                  onAgain={() => undefined}
                />
              ) : (
                <Loading what="the number" />
              )
            ) : (
              <>
                <Headline
                  headline={own.data.headline}
                  format={metric.format}
                  brand={brand}
                  // A plan gap is measured against the plan: its change on last
                  // year would be a percent of a percent.
                  compare={sum?.share === true ? "none" : own.data.compare}
                />
                <p className="mt-2 mb-4 text-meta text-ink-muted">
                  {periodLabel(own.data.period)}{" "}
                  {toDay(own.data.to, brand.locale)}
                  {sum?.share === true
                    ? ", against plan"
                    : own.data.compare !== "none" && ", against last year"}
                </p>
                <Suspense fallback={<div className="h-56" />}>
                  <Trend
                    name={name}
                    answer={own.data}
                    against={against}
                    arriving={
                      arriving && {
                        from: arriving.from,
                        text: `${arriving.term.name} can still change`,
                      }
                    }
                    fromZero={rollup === "sum" || against !== undefined}
                    format={adds}
                    brand={brand}
                  />
                </Suspense>
              </>
            )}
          </section>
        )}
        {(question !== undefined || decision !== undefined) && (
          <div className="metric-asks">
            {(
              [
                ["Question", question],
                ["Decision", decision],
              ] as const
            ).map(([section, text]) =>
              text === undefined ? null : (
                <section key={section} aria-label={SECTION_TITLES[section]}>
                  <h2 className="text-meta font-medium text-ink-muted">
                    {SECTION_TITLES[section]}
                  </h2>
                  {markdown(text)}
                </section>
              ),
            )}
          </div>
        )}
      </div>
      <HowItAddsUp
        metric={metric}
        sum={sum}
        amounts={amounts}
        own={
          own.data && {
            value: own.data.headline.value,
            format: metric.format,
          }
        }
        name={name}
        resolve={resolve}
        markdown={markdown}
      />
      {(watchOut !== undefined || moves) && (
        <div className="metric-pair">
          {watchOut !== undefined && (
            <section aria-label="Watch out" className="min-w-0">
              <h2 className="section-title mb-3 flex items-center gap-2">
                <TriangleAlert
                  size={16}
                  strokeWidth={1.75}
                  aria-hidden="true"
                  className="shrink-0 text-warning"
                />
                Watch out
              </h2>
              <Points text={watchOut} markdown={markdown} />
            </section>
          )}
          {moves && (
            <section aria-label="When it moves" className="min-w-0">
              <h2 className="section-title mb-3">
                {SECTION_TITLES["When it moves"]}
              </h2>
              <WhenItMoves
                metric={metric}
                markdown={markdown}
                nameOf={nameOf}
              />
            </section>
          )}
        </div>
      )}
      {instead.length > 0 && (
        <section aria-label="Use instead" className="mt-10">
          <h2 className="section-title mb-3">
            {SECTION_TITLES["Use instead"]}
          </h2>
          <UseInstead
            metric={metric}
            markdown={markdown}
            nameOf={nameOf}
            numberOf={(index) => {
              const answer = others[index];
              if (
                answer === undefined ||
                answer.headline.value === null ||
                brand === undefined
              )
                return null;
              const value = formatValue(
                answer.headline.value,
                answer.format ?? null,
                brand,
              );
              return sameDays(answer) ? (
                value
              ) : (
                <>
                  {value}
                  <span className="block text-meta text-ink-muted">
                    to {toDay(answer.to, brand.locale)}
                  </span>
                </>
              );
            }}
          />
        </section>
      )}
      <div
        className="folds mt-10"
        aria-label="More about this metric"
        role="group"
      >
        <h2 className="sr-only">More about this metric</h2>
        {(splitBy.length > 0 ||
          readBy !== undefined ||
          rollup !== undefined ||
          Boolean(metric.time_grain)) && (
          <Fold
            title="Split it by"
            preview={
              splitNamesShown.length === 0
                ? readBy === undefined
                  ? "No fields yet"
                  : "The fields it can be read by"
                : `${splitNamesShown.slice(0, SPLIT_BY_SHOWN).join(", ")}${splitNamesShown.length > SPLIT_BY_SHOWN ? ` and ${String(splitNamesShown.length - SPLIT_BY_SHOWN)} more` : ""}`
            }
          >
            <dl className="facts metric-facts">
              {splitBy.length > 0 && (
                <Fact name="In the Values tab" source="git">
                  {splitBy.map(({ text, name: key }, index) => (
                    <Fragment key={key}>
                      {index > 0 && ", "}
                      <Explained
                        alone
                        meaning={breakdownMeaning(metric, key, text)}
                      >
                        {text}
                      </Explained>
                    </Fragment>
                  ))}
                </Fact>
              )}
              {readBy !== undefined && (
                <Fact name="Can also be read by" source="git">
                  <ReadItBy text={readBy} />
                </Fact>
              )}
              {metric.time_grain && (
                <Fact name="Time grain" source="git">
                  {sentence(metric.time_grain)}
                </Fact>
              )}
              {rollup && (
                <Fact name="Adds up as" source="git">
                  {sentence(rollup)}
                </Fact>
              )}
            </dl>
          </Fold>
        )}
        <Fold
          title="Used on"
          preview={
            metric.used_on
              ? usedOnHint(metric.used_on)
              : metric.reports.length === 0
                ? "Not on a report yet"
                : `${String(metric.reports.length)} ${metric.reports.length === 1 ? "report" : "reports"}`
          }
        >
          <UsedOn metric={metric} />
        </Fold>
        <BuiltFromFold
          metric={metric}
          dataset={dataset}
          datasetLabel={datasetLabel}
          graph={!unlisted}
        />
        {lists.some(([, list]) => list.anchors.length > 0) && (
          <RelatedFold metric={metric} />
        )}
        <Fold title="Freshness and tests" preview={freshnessPreview(metric)}>
          <FreshnessFacts metric={metric} />
        </Fold>
        <Fold
          title="Name, owner and code"
          preview={[
            tier && sentence(tier),
            owner && sentence(owner),
            alsoCalled && `also called ${alsoCalled}`,
          ]
            .filter(Boolean)
            .join(", ")}
        >
          <div className="fact-marks space-y-4">
            <dl className="facts metric-facts">
              <Fact name="Full name" source="git">
                {metric.label ?? sentence(words(metric.name))}
              </Fact>
              {alsoCalled !== undefined && (
                <Fact name="Also called" source="git">
                  {alsoCalled}
                </Fact>
              )}
              {!unlisted && (
                <Fact name="Business owner" source="app">
                  <OwnerFact
                    name={qualified}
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
              {direction && (
                <Fact name="Better when" source="git">
                  {sentence(words(direction))}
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
              {format && (
                <Fact name="Format" source="git">
                  {format}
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
                  <code className="break-words">{metric.time_column}</code>
                </Fact>
              )}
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
              {metric.policy_tags?.length ? (
                <Fact name="Policy tags" source="git">
                  <PolicyTags
                    tags={metric.policy_tags}
                    unfit={metric.policy_tags_unfit}
                    notes={false}
                  />
                </Fact>
              ) : null}
              {metric.tags.length > 0 && (
                <Fact name="Tags" source="git">
                  <span className="def-tags">
                    {metric.tags.map((entry) => (
                      <code key={entry}>{entry}</code>
                    ))}
                  </span>
                </Fact>
              )}
            </dl>
            <CopyValue
              label="Name in code"
              name="Copy name in code"
              value={metric.name}
            />
            {metric.definition_hidden === true ? (
              <div data-definition-hidden>
                <NotVisible size="line" />
              </div>
            ) : metric.aql ? (
              <>
                {/[^\w.\s]/u.test(metric.aql) && (
                  <Formula aql={metric.aql} resolve={resolve} />
                )}
                <CopyValue label="AQL expression" value={metric.aql} />
              </>
            ) : (
              <p className="text-ink-muted">No AQL expression is available.</p>
            )}
            <p className="fact-legend text-meta text-ink-muted">
              <span className="fact-src" data-src="git" /> reviewed in a pull
              request · <span className="fact-src" data-src="app" /> set by a
              person, audited ·{" "}
              <span className="fact-src" data-src="measured" /> measured
            </p>
          </div>
        </Fold>
        {metric.changes && <ChangesFold changes={metric.changes} />}
      </div>
      <div className="mt-10">
        <QuestionsSection
          kind="metric"
          target={qualified}
          label={metric.label ?? sentence(words(metric.name))}
        />
      </div>
    </>
  );
}

/** The apps and reports that show the metric; the API counts pages but does not name them. */
function UsedOn({ metric }: { metric: Metric }) {
  const apps = metric.used_on?.apps ?? [];
  if (apps.length === 0 && metric.reports.length === 0)
    return (
      <p className="text-ink-muted">
        {(metric.used_on?.pages ?? 0) > 0
          ? "Shown on pages of the book, and on no app or report."
          : "Nothing shows this metric yet."}
      </p>
    );
  return (
    <ul className="space-y-1">
      {apps.map((app) => (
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
          <span className="ml-2 text-meta text-ink-muted">Report</span>
        </li>
      ))}
    </ul>
  );
}
