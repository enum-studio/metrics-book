import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { modelPagesQuery, modelTestsQuery } from "../../api/catalog";
import { calendarDate } from "../../shell/dates";
import { Fact, SideGroup } from "../../shell/facts";
import { DetailColumns, ReadableName, Section } from "../../shell/page";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { sentence } from "../../shell/text";
import type { LineageState } from "../../url-state";
import {
  DataFreshnessDetails,
  dataThrough,
  Timestamp,
} from "../data-freshness";
import { firstSentence, Fold, SideFold } from "../metric/folds";
import { ModelColumns } from "../models/columns";
import { modelProfileQuery } from "../models/profile-query";
import { testCounts } from "../models/tests";
import type { LineageNode } from "./graph";
import { ModelManifest } from "./manifest";
import { modelDocumentation } from "./model-documentation";
import { lineageQuery, nextTo, nodeId, rootOnly } from "./queries";

/** How many columns the page shows before "Show all". */
const COLUMNS_SHOWN = 8;
/** How many names a line of links shows before "and N more". */
const LINKS_SHOWN = 4;

function Prose({ text }: { text: string }) {
  return (
    <div className="lineage-prose max-w-(--measure) space-y-2">
      <ReactMarkdown
        components={{ h1: "h3", h2: "h3" }}
        allowedElements={[
          "p",
          "strong",
          "em",
          "code",
          "pre",
          "ul",
          "ol",
          "li",
          "blockquote",
          "h1",
          "h2",
          "h3",
          "h4",
        ]}
        unwrapDisallowed
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

/** Names on one wrapping line, the rest behind "and N more". */
function Names({ items }: { items: readonly ReactNode[] }) {
  const line = (shown: readonly ReactNode[]) =>
    shown.map((item, index) => (
      <Fragment key={index}>
        {index > 0 && ", "}
        {item}
      </Fragment>
    ));
  // One more name is shorter than "and 1 more".
  const cut = items.length > LINKS_SHOWN + 1 ? LINKS_SHOWN : items.length;
  return (
    <>
      {line(items.slice(0, cut))}
      {items.length > cut && (
        <details className="mt-1">
          <summary className="cursor-pointer text-meta text-ink-secondary">
            and {items.length - cut} more
          </summary>
          {line(items.slice(cut))}
        </details>
      )}
    </>
  );
}

const tableLink = (node: LineageNode) => (
  <Link className="link" to="/catalog/lineage/$node" params={{ node: node.id }}>
    <ReadableName value={node.name} />
  </Link>
);

/** One line of "Comes from" or "Used by": how many of a kind, and which. */
function Neighbours({
  one,
  many,
  items,
}: {
  one: string;
  many: string;
  items: readonly ReactNode[];
}) {
  if (items.length === 0) return null;
  return (
    <div>
      <dt>
        {items.length} {items.length === 1 ? one : many}
      </dt>
      <dd>
        <Names items={items} />
      </dd>
    </div>
  );
}

const LAYERS = [
  { layer: "mart", one: "mart", many: "marts" },
  {
    layer: "intermediate",
    one: "intermediate model",
    many: "intermediate models",
  },
  { layer: "staging", one: "staging model", many: "staging models" },
] as const;

/**
 * Models a layer at a time: a staging model and the mart built from it often
 * read alike once their prefixes are gone.
 */
function ByLayer({ models }: { models: readonly LineageNode[] }) {
  const named = new Set<string>(LAYERS.map(({ layer }) => layer));
  return (
    <>
      {LAYERS.map(({ layer, one, many }) => (
        <Neighbours
          key={layer}
          one={one}
          many={many}
          items={models.filter((each) => each.layer === layer).map(tableLink)}
        />
      ))}
      <Neighbours
        one="other model"
        many="other models"
        items={models.filter((each) => !named.has(each.layer)).map(tableLink)}
      />
    </>
  );
}

/** What the model reads and what reads it, one step each way. */
function Flow({
  address,
  node,
  state,
}: {
  /** The page's own address, which its reads are kept under. */
  address: string;
  node: LineageNode;
  state: LineageState;
}) {
  const graph = useQuery(lineageQuery(address, nextTo(state)));
  const shown = useQuery(modelPagesQuery(node.name));
  const pages = shown.data?.pages ?? [];
  const ids = (up: boolean) =>
    new Set(
      (graph.data?.edges ?? []).flatMap((edge) =>
        up && edge.child_id === node.id
          ? [edge.parent_id]
          : !up && edge.parent_id === node.id
            ? [edge.child_id]
            : [],
      ),
    );
  const above = ids(true);
  const below = ids(false);
  const nodes = graph.data?.nodes ?? [];
  const of = (found: ReadonlySet<string>, kind: LineageNode["node_kind"]) =>
    nodes.filter((each) => each.node_kind === kind && found.has(each.id));
  const datasets = node.datasets ?? [];
  const metrics = of(below, "metric");
  const readers = of(below, "dbt_model");
  const body = (
    filled: boolean,
    empty: string,
    children: ReactNode,
    waiting = false,
  ) =>
    graph.isPending || waiting ? (
      <p className="text-ink-muted">Loading…</p>
    ) : graph.isError ? (
      <p className="text-ink-muted">Not available right now.</p>
    ) : filled ? (
      <dl className="facts">{children}</dl>
    ) : (
      <p className="text-ink-muted">{empty}</p>
    );
  const raw = of(above, "raw_table");
  const models = of(above, "dbt_model");
  return (
    <div
      // Below the two-column page the facts stand under this, so it keeps
      // about its own height while it loads and they do not move far.
      className={`grid min-w-0 content-start gap-6 md:grid-cols-2 ${graph.isPending ? "max-md:min-h-160 md:max-lg:min-h-72" : ""}`}
      data-model-flow
    >
      <Section title="Comes from">
        {body(
          raw.length + models.length > 0,
          "Reads no other table.",
          <>
            <Neighbours
              one="raw table"
              many="raw tables"
              items={raw.map(tableLink)}
            />
            <ByLayer models={models} />
          </>,
        )}
      </Section>
      <Section title="Used by">
        {body(
          metrics.length + readers.length + pages.length > 0,
          "Nothing reads it yet.",
          <>
            <Neighbours
              one="page"
              many="pages"
              items={pages.map((page) => (
                <Link
                  className="link"
                  to="/pages/$"
                  params={{ _splat: page.path }}
                >
                  {page.title}
                </Link>
              ))}
            />
            {shown.isError && metrics.length > 0 && (
              <div>
                <dt>Pages</dt>
                <dd className="text-ink-muted">Not available right now</dd>
              </div>
            )}
            <Neighbours
              one="metric"
              many="metrics"
              items={metrics.map((metric) =>
                metric.dataset ? (
                  <Link
                    className="link"
                    to="/catalog/metrics/$dataset/$metric"
                    params={{ dataset: metric.dataset, metric: metric.name }}
                  >
                    {metric.label ?? sentence(metric.name)}
                  </Link>
                ) : (
                  (metric.label ?? sentence(metric.name))
                ),
              )}
            />
            <Neighbours
              one="dataset"
              many="datasets"
              items={
                metrics.length === 0
                  ? []
                  : datasets.map((dataset) => (
                      <Link
                        className="link"
                        to="/catalog/datasets/$name"
                        params={{ name: dataset.name }}
                      >
                        {dataset.label ?? sentence(dataset.name)}
                      </Link>
                    ))
              }
            />
            <ByLayer models={readers} />
          </>,
          // The pages come first, so the list waits for them rather than
          // moving; a failed read is tried again without holding the rest.
          shown.isPending && shown.failureCount === 0,
        )}
      </Section>
    </div>
  );
}

/** "10 of 10 passing", with what does not pass set apart. */
function Tests({ name }: { name: string }) {
  const tests = useQuery(modelTestsQuery(name));
  if (tests.isPending) return <span className="text-ink-muted">Loading…</span>;
  if (!tests.data)
    return <span className="text-ink-muted">Not available right now</span>;
  const { passed, warned, failed, total, at } = testCounts(tests.data);
  if (tests.data.tests.length === 0)
    return <span className="text-ink-muted">No tests</span>;
  if (total === 0) return <span className="text-ink-muted">Not run yet</span>;
  return (
    <>
      {passed} of {total} passing
      {failed > 0 && (
        <span className="block font-medium text-worse">{failed} failing</span>
      )}
      {warned > 0 && (
        <span className="block text-ink-secondary">
          {warned} with a warning
        </span>
      )}
      {at !== null && (
        <span className="block text-meta text-ink-secondary">
          Last run {calendarDate(at)}
        </span>
      )}
    </>
  );
}

function Rows({ name }: { name: string }) {
  const read = useQuery(modelProfileQuery(name));
  const profile = read.data?.profile;
  if (read.isPending) return <span className="text-ink-muted">Loading…</span>;
  if (!profile) return <span className="text-ink-muted">Not counted yet</span>;
  return (
    <>
      {profile.row_count.toLocaleString("en-GB")}
      {profile.sampled && " in the sample"}
      <span className="block text-meta text-ink-secondary">
        Counted {calendarDate(profile.measured_at)}
      </span>
    </>
  );
}

/**
 * A model's first view: what one row is and what it is for, where it comes
 * from and who uses it, then its columns. Whether it is fresh, tested and how
 * large it is stands beside the text, engineer facts folded below that.
 */
export function ModelOverview({
  node,
  state,
}: {
  node: string;
  state: LineageState;
}) {
  const read = useQuery({
    ...lineageQuery(node, rootOnly(state)),
    placeholderData: keepPreviousData,
  });
  // The parts below share these answers; asked for here, they do not wait for
  // the model's own.
  const name = nodeId(node).slice("dbt_model:".length);
  useQuery(lineageQuery(node, nextTo(state)));
  useQuery(modelPagesQuery(name));
  useQuery(modelTestsQuery(name));
  useQuery(modelProfileQuery(name));
  const [all, setAll] = useState(false);
  if (read.isError) return <ErrorState error={read.error} />;
  if (read.isPending) return <Loading what="model details" />;
  const root = read.data.root;
  if (!root)
    return (
      <EmptyState title="Model unavailable">
        This model has no visible catalog entry.
      </EmptyState>
    );
  const written = modelDocumentation(root.documentation ?? root.description);
  const grain = written.grain ?? root.manifest?.grain ?? null;
  const freshness = root.data_freshness;
  const through = dataThrough(freshness);
  const columns = root.columns ?? [];
  const keys = root.manifest?.primary_key ?? [];
  return (
    <>
      <DetailColumns
        sideLabel="Facts about this model"
        main={
          <>
            <div
              className={`grid min-w-0 gap-6 ${written.purpose ? "md:grid-cols-2" : ""}`}
            >
              <Section title="What one row is">
                {grain ? (
                  <Prose text={grain} />
                ) : (
                  <p className="text-ink-muted">Not written yet.</p>
                )}
              </Section>
              {written.purpose && (
                <Section title="What it is for">
                  <Prose text={written.purpose} />
                </Section>
              )}
            </div>
            <Flow key={root.id} address={node} node={root} state={state} />
          </>
        }
        side={
          <>
            <SideGroup title="Right now" across>
              <Fact name="Last built" source="measured">
                {freshness?.transformed_at ? (
                  <>
                    <Timestamp value={freshness.transformed_at} short /> UTC
                  </>
                ) : (
                  <span className="text-ink-muted">Not recorded yet</span>
                )}
              </Fact>
              <Fact name="Data through" source="measured">
                {through ? (
                  <>
                    <Timestamp value={through} short /> UTC
                  </>
                ) : (
                  <span className="text-ink-muted">Not recorded yet</span>
                )}
              </Fact>
              <Fact name="Tests" source="measured">
                <Tests name={root.name} />
              </Fact>
              <Fact name="Rows" source="measured">
                <Rows name={root.name} />
              </Fact>
            </SideGroup>
            {freshness && (
              <SideFold title="Sources" hint="Last loaded">
                <DataFreshnessDetails freshness={freshness} compact />
              </SideFold>
            )}
            <SideFold title="Details" hint="Storage, contract, code">
              <ModelManifest
                manifest={root.manifest}
                materialization={root.materialization}
              />
              {root.source_url && (
                <a
                  className="link mt-3 inline-block"
                  href={root.source_url}
                  target="_blank"
                  rel="noreferrer"
                >
                  SQL on GitHub
                </a>
              )}
            </SideFold>
          </>
        }
      />
      <div className="block-stack mt-8 flex min-w-0 flex-col">
        <div>
          <ModelColumns
            node={root}
            profiling={false}
            keys={keys}
            shown={all ? undefined : COLUMNS_SHOWN}
          />
          {!all && columns.length > COLUMNS_SHOWN && (
            <button
              type="button"
              className="mb-button mt-3"
              onClick={() => {
                setAll(true);
              }}
            >
              Show all {columns.length} columns
            </button>
          )}
        </div>
        {written.how && (
          <Section title="How it is worked out">
            <Prose text={written.how} />
          </Section>
        )}
        {(written.leavesOut ?? written.limits) && (
          <section
            aria-label="Keep in mind"
            className="grid min-w-0 gap-6 rounded-card border border-border bg-sunken p-4 md:grid-flow-col md:auto-cols-fr"
          >
            {written.leavesOut && (
              <div>
                <h2 className="section-title mb-2">What it leaves out</h2>
                <Prose text={written.leavesOut} />
              </div>
            )}
            {written.limits && (
              <div>
                <h2 className="section-title mb-2">Known limits</h2>
                <Prose text={written.limits} />
              </div>
            )}
          </section>
        )}
        {written.more && (
          <div className="folds">
            <Fold
              title="More notes"
              preview={firstSentence(
                written.more.replace(/^#{1,6} .*$/gmu, ""),
              )}
            >
              <Prose text={written.more} />
            </Fold>
          </div>
        )}
      </div>
    </>
  );
}
