import { useQuery } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { treeQuery, type Tree } from "../../../api/catalog";
import { arithmetic, Formula } from "../../../catalog/formula/formula";
import { Markdown } from "../../../catalog/markdown/markdown";
import { ReadItBy } from "../../../catalog/metric/sections";
import { MetricLink } from "../../../catalog/metric/sheet-link";
import {
  metricQuery,
  linked,
  operands,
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
import { Loading } from "../../../shell/states";
import { sentence } from "../../../shell/text";
import { BlockEmpty, BlockFailure } from "../state";
import { metricRef, type BlockProps } from "../types";
import { PreviewIdentity } from "../../preview-context";

export type CardMetric = Pick<
  Metric,
  | "name"
  | "label"
  | "tags"
  | "formula"
  | "when_to_use"
  | "documentation"
  | "who_may_see"
  | "where_it_sits"
  | "moves_with"
>;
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
  const resolve = operands(tree, dataset);
  const markdown = (text: string) => (
    <Markdown
      text={text}
      lookup={(key) => linked(resolve(key))}
      label={(key) => resolve(key)?.label}
    />
  );
  const docs = metric.documentation ?? {};
  const team = metric.tags.find((tag) => tag.startsWith("owner:"))?.slice(6);
  const fields = [
    ["Why it matters", docs["Why it matters"]],
    ["Use for", metric.when_to_use],
    ["Not for", docs["Not for"]],
    ["Decisions", docs.Decisions],
    ["When it moves", docs["When it moves"]],
    ["Read it by", docs["Read it by"]],
    ["Formula", metric.formula],
    ["Not the same as", docs["Not the same as"]],
    ["Caveats", docs.Caveats],
    ["Also called", docs["Also called"]],
    ["Who may see it", metric.who_may_see],
  ];
  const moves = [...(metric.moves_with ?? [])].sort(
    (left, right) =>
      IMPORTANCE[left.importance] - IMPORTANCE[right.importance] ||
      left.metric.localeCompare(right.metric),
  );
  return (
    <article className="min-w-0 rounded-card border border-border bg-surface p-4 md:p-6">
      <h3 className="text-heading mb-6" title={metric.name}>
        {metric.label ?? sentence(metric.name)}
      </h3>
      <div className="grid min-w-0 grid-cols-1 gap-6 md:grid-cols-2">
        {fields.map(([label, text]) => {
          if (!text?.trim()) return null;
          const expression = label === "Formula" ? arithmetic(text) : null;
          return (
            <section key={label} className="min-w-0 break-words">
              <h4 className="text-meta text-ink-secondary mb-2">{label}</h4>
              {label === "Read it by" ? (
                <ReadItBy text={text} />
              ) : expression === null ? (
                markdown(text)
              ) : (
                <Formula aql={expression} resolve={resolve} />
              )}
            </section>
          );
        })}
        {(owners === null
          ? team !== undefined
          : owners.owner_team !== null || owners.owner !== null) && (
          <section className="min-w-0 break-words">
            <h4 className="text-meta text-ink-secondary mb-2">Owner</h4>
            <p>
              {owners === null ? (
                <span title={team}>{team && sentence(team)}</span>
              ) : (
                <OwnerLine owners={owners} />
              )}
            </p>
          </section>
        )}
      </div>
      {moves.length > 0 && (
        <section data-moves-with className="mt-6 border-t border-border pt-6">
          <h4 className="text-meta text-ink-secondary mb-2">Moves with it</h4>
          <ul className="divide-y divide-border">
            {(all ? moves : moves.slice(0, show)).map((move) => (
              <li
                key={move.metric}
                className="grid grid-cols-1 gap-2 py-3 md:grid-cols-2"
              >
                <MetricLink
                  dataset={move.dataset}
                  metric={move.metric}
                  title={move.metric}
                  className="link"
                >
                  {capitalise(move.label ?? sentence(move.metric))}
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
          {!all && moves.length > show && (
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
    return <Loading what="the metric documentation" />;
  const ownership = readsOwners ? owners.data : null;
  if (ownership === undefined) return <Loading what="metric ownership" />;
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
