import { useQuery } from "@tanstack/react-query";
import { Fragment, useContext, useState } from "react";
import { treeQuery, type Tree } from "../../../api/catalog";
import { arithmetic, Formula } from "../../../catalog/formula/formula";
import { ReportMarkdown } from "../deferred";
import {
  checkFirst,
  ReadItBy,
  UseInstead,
} from "../../../catalog/metric/sections";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import {
  metricQuery,
  linked,
  nameFrom,
  operands,
  shortly,
  type Metric,
} from "../../../catalog/metric/queries";
import {
  isTemplateLibraryId,
  qualifiedMetricName,
} from "../../../catalog/metric/identity";
import {
  OwnerLine,
  ownersQuery,
  type Owners,
} from "../../../catalog/metric/ownership";
import { accountQueryReference } from "../../../api/account-reference";
import { sentence } from "../../../shell/text";
import { BlockEmpty, BlockFailure } from "../state";
import { ShowAll } from "../show-all";
import { metricRef, type BlockProps } from "../types";
import { PreviewIdentity } from "../../preview-context";
import { BlockSkeleton } from "../skeleton";

export type CardMetric = Pick<
  Metric,
  | "name"
  | "label"
  | "summary"
  | "tags"
  | "formula"
  | "question"
  | "use_instead"
  | "documentation"
  | "who_may_see"
  | "where_it_sits"
  | "moves_with"
> &
  Partial<Pick<Metric, "built_from" | "mentions">>;
const capitalise = (text: string) =>
  text.replace(/^\p{Ll}/u, (initial) => initial.toUpperCase());
const IMPORTANCE = { critical: 0, high: 1, medium: 2, low: 3 };

export function MetricCardContent({
  metric,
  tree,
  dataset,
  show,
  owners,
}: {
  owners: Owners | null;
  metric: CardMetric;
  tree: Tree;
  dataset: string;
  show: number;
}) {
  const [all, setAll] = useState(false);
  // A file has nothing to press, so it says how much of the list it shows.
  const file = useContext(PreviewIdentity) !== undefined;
  const resolve = operands(tree, dataset, metric);
  const markdown = (text: string) => (
    <ReportMarkdown
      text={text}
      lookup={(key) => linked(resolve(key))}
      label={(key) => resolve(key)?.short}
      names
    />
  );
  const docs = metric.documentation ?? {};
  const team = metric.tags.find((tag) => tag.startsWith("owner:"))?.slice(6);
  const filled = (text: string | null | undefined): text is string =>
    Boolean(text?.trim());
  const present = (entries: [string, string | null | undefined][]) =>
    entries.flatMap(([label, text]) =>
      filled(text) ? [[label, text] as const] : [],
    );
  const summary = filled(metric.summary) ? metric.summary : null;
  const who = filled(metric.who_may_see) ? metric.who_may_see : null;
  const formula = filled(metric.formula) ? metric.formula : null;
  const expression = formula === null ? null : arithmetic(formula);
  const watchOut = filled(docs["Watch out"]) ? docs["Watch out"] : null;
  const instead = metric.use_instead ?? [];
  const usage = present([
    ["The question it answers", metric.question],
    ["What it helps decide", docs.Decision],
    ["When it moves", checkFirst({ ...metric, definition: null })],
  ]);
  const reference = present([
    ["Read it by", docs["Read it by"]],
    ["Short name", docs["Short name"]],
    ["Also called", docs["Also called"]],
  ]);
  const owned =
    owners === null
      ? team !== undefined
      : owners.owner_team !== null || owners.owner !== null;
  const moves = [...(metric.moves_with ?? [])].sort(
    (left, right) =>
      IMPORTANCE[left.importance] - IMPORTANCE[right.importance] ||
      left.metric.localeCompare(right.metric),
  );
  // A business reader's order: what it is, then how it is counted and what to
  // watch, then what it is for and what to read instead, then what moves with
  // it. Names and synonyms are reference, so they sit last and quieter, with
  // who owns it and who may see it.
  return (
    <article className="@container min-w-0 rounded-card border border-border bg-surface p-4 text-body text-ink md:p-6">
      <h3 className="mb-type-title tracking-tight text-ink" title={metric.name}>
        {metric.label ?? sentence(metric.name)}
      </h3>
      {summary !== null && (
        <div
          data-card-summary
          className="mt-2 max-w-(--measure) text-ink-secondary"
        >
          {markdown(summary)}
        </div>
      )}
      {(formula !== null || watchOut !== null) && (
        <section
          data-card-group="counted"
          className="mt-6 border-t border-border pt-5 min-w-0 break-words"
        >
          <h4 className="mb-type-heading mb-3 text-ink">How it is counted</h4>
          {formula !== null &&
            (expression === null ? (
              markdown(formula)
            ) : (
              <Formula aql={expression} resolve={shortly(resolve)} />
            ))}
          {filled(docs["Left out"]) && (
            <p data-card-left-out className="mt-3 text-ink-secondary">
              Left out: {docs["Left out"].trim().replace(/\.$/u, "")}.
            </p>
          )}
          {watchOut !== null && (
            <section
              data-card-watch-out
              className="mt-4 rounded-card border border-border bg-sunken p-4"
            >
              <h5 className="section-title mb-1">Watch out</h5>
              {markdown(watchOut)}
            </section>
          )}
        </section>
      )}
      {usage.length > 0 && (
        <section
          data-card-group="using"
          className="mt-6 border-t border-border pt-5"
        >
          <h4 className="mb-type-heading mb-3 text-ink">Using it</h4>
          <div className="grid min-w-0 grid-cols-1 gap-5 @2xl:grid-cols-2">
            {usage.map(([label, text]) => (
              <section key={label} className="min-w-0 break-words">
                <h5 className="section-title mb-1">{label}</h5>
                {markdown(text)}
              </section>
            ))}
          </div>
        </section>
      )}
      {instead.length > 0 && (
        <section data-card-instead className="mt-6 border-t border-border pt-5">
          <h4 className="mb-type-heading mb-3 text-ink">
            Looking for another number?
          </h4>
          <UseInstead
            metric={{ ...metric, definition: null }}
            markdown={markdown}
            nameOf={nameFrom(resolve)}
          />
        </section>
      )}
      {moves.length > 0 && (
        <section data-moves-with className="mt-6 border-t border-border pt-5">
          <h4 className="mb-type-heading mb-3 text-ink">Moves with it</h4>
          <ul className="divide-y divide-border">
            {(all ? moves : moves.slice(0, show)).map((move) => (
              <li
                key={move.metric}
                className="grid grid-cols-1 gap-2 py-3 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]"
              >
                <MetricLink
                  dataset={move.dataset}
                  metric={move.metric}
                  title={move.metric}
                  className="link"
                >
                  {capitalise(nameFrom(resolve)(move))}
                </MetricLink>
                <div>
                  <span className="text-meta text-ink-secondary">
                    {sentence(move.direction)}
                  </span>
                  {markdown(capitalise(move.reason))}
                </div>
              </li>
            ))}
          </ul>
          {moves.length > show && file && (
            <ShowAll
              show={show}
              total={moves.length}
              expanded={all}
              onChange={setAll}
              className="mt-3"
            />
          )}
          {!all && moves.length > show && !file && (
            <button
              className="mb-button mt-3"
              onClick={() => {
                setAll(true);
              }}
            >
              Show all {moves.length}
            </button>
          )}
        </section>
      )}
      {reference.length > 0 && (
        <dl
          data-card-reference
          className="mt-6 grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 rounded-card bg-sunken p-4 text-ink-secondary @xl:grid-cols-[9rem_minmax(0,1fr)] @xl:gap-y-3"
        >
          {reference.map(([label, text]) => (
            <Fragment key={label}>
              <dt className="text-ui font-semibold text-ink-secondary">
                {label}
              </dt>
              <dd className="mb-2 min-w-0 break-words @xl:mb-0">
                {label === "Read it by" ? (
                  <ReadItBy text={text} />
                ) : (
                  markdown(text)
                )}
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {(owned || who !== null) && (
        <p data-card-meta className="mt-4 text-meta text-ink-muted">
          {owned && (
            <span data-card-owner>
              Owner:{" "}
              {owners === null ? (
                <span title={team}>{team && sentence(team)}</span>
              ) : (
                <OwnerLine owners={owners} />
              )}
            </span>
          )}
          {owned && who !== null && " · "}
          {who !== null && <span data-card-who>Who may see it: {who}</span>}
        </p>
      )}
    </article>
  );
}

function Card({
  reference,
  show,
}: {
  reference: { dataset: string; metric: string };
  show: number;
}) {
  const detail = useQuery(metricQuery(reference.dataset, reference.metric));
  const tree = useQuery(treeQuery);
  const previewIdentity = useContext(PreviewIdentity);
  const inProject = !isTemplateLibraryId(reference.dataset);
  const readsAccount = inProject && previewIdentity === undefined;
  const me = useQuery({ ...accountQueryReference, enabled: readsAccount });
  const readsOwners =
    inProject &&
    (previewIdentity === "person" ||
      (readsAccount && me.data?.kind === "person"));
  const owners = useQuery({
    ...ownersQuery(qualifiedMetricName(reference.dataset, reference.metric)),
    enabled: readsOwners,
  });
  const error =
    detail.error ??
    tree.error ??
    (readsOwners ? owners.error : null) ??
    (readsAccount ? me.error : null);
  if (error) return <BlockFailure error={error} />;
  if (
    detail.data === undefined ||
    tree.data === undefined ||
    (readsAccount && me.data === undefined)
  )
    return (
      <BlockSkeleton
        what="the metric documentation"
        shape="card"
        waits={[detail, tree]}
      />
    );
  const ownership = readsOwners ? owners.data : null;
  if (ownership === undefined)
    return (
      <BlockSkeleton what="metric ownership" shape="card" waits={[owners]} />
    );
  return (
    <MetricCardContent
      key={detail.data.name}
      metric={detail.data}
      tree={tree.data}
      dataset={reference.dataset}
      show={show}
      owners={ownership}
    />
  );
}
export default function MetricCard({ inputs }: BlockProps) {
  const reference = metricRef(inputs.metric);
  if (reference === undefined)
    return <BlockEmpty>This block names no metric.</BlockEmpty>;
  return (
    <Card
      reference={reference}
      show={typeof inputs.moves_with === "number" ? inputs.moves_with : 6}
    />
  );
}
