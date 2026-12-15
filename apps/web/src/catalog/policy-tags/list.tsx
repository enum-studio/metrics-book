import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { DataRow, DataTable } from "../../shell/data-table";
import { Hint } from "../../shell/hint";
import { maskResult, sentenceCase, TOTALS } from "../../shell/mask-words";
import { Breadcrumbs, catalogCrumb, Section } from "../../shell/page";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { CUT, WITHOUT_HINT, TOTALS_HINT } from "./words";
import {
  carriedBy,
  policyTagsQuery,
  problemCount,
  type PolicyTags,
} from "./data";
import { Problems } from "./problems";

const HEAD = [
  "Policy tag",
  "You see",
  {
    label: "Without access",
    heading: (
      <span className="inline-flex items-center gap-1">
        Without access
        <Hint about="Without access">{WITHOUT_HINT}</Hint>
      </span>
    ),
  },
  {
    label: "Totals",
    heading: (
      <span className="inline-flex items-center gap-1">
        Totals
        <Hint about="Totals">{TOTALS_HINT}</Hint>
      </span>
    ),
  },
  "Carried by",
] as const;

/** Every policy tag of the project: what it covers, what it hides and where it sits. */
export default function PolicyTagList() {
  const answer = useQuery(policyTagsQuery);
  if (answer.isPending) return <Loading what="policy tags" />;
  if (answer.error) return <ErrorState error={answer.error} />;
  return <PolicyTagListContent answer={answer.data} />;
}

export function PolicyTagListContent({ answer }: { answer: PolicyTags }) {
  const { policy_tags: tags, problems, truncated } = answer;
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">Policy tags</h1>
      <p className="page-note">
        Changed in the project, through a reviewed pull request.
      </p>
      {tags.length === 0 ? (
        <EmptyState title="No policy tags yet">
          Declare one in the project through a pull request, and every column
          that carries it is masked.
        </EmptyState>
      ) : (
        <div className="mt-4">
          <DataTable label="Policy tags" head={HEAD}>
            {tags.map((tag) => (
              <DataRow
                key={tag.name}
                linked
                cells={[
                  <div key="name">
                    <Link
                      to="/catalog/policy-tags/$name"
                      params={{ name: tag.name }}
                      className="row-link font-medium"
                    >
                      {tag.name}
                    </Link>
                    {tag.description !== null && (
                      <p className="mt-0.5 max-w-(--measure) font-normal text-ink-secondary">
                        {tag.description}
                      </p>
                    )}
                  </div>,
                  tag.masked ? (
                    sentenceCase(maskResult(tag))
                  ) : (
                    <strong key="you" className="font-medium text-ink">
                      The real value
                    </strong>
                  ),
                  sentenceCase(maskResult(tag)),
                  TOTALS[tag.aggregates].label,
                  <div key="carried">
                    {carriedBy(tag.counts)}
                    {tag.problem_count > 0 && (
                      <p className="mt-0.5 text-meta text-ink-muted">
                        {problemCount(tag.problem_count)}
                      </p>
                    )}
                  </div>,
                ]}
              />
            ))}
          </DataTable>
        </div>
      )}
      {problems.length > 0 && (
        <div className="mt-8">
          <Section title="Problems">
            <Problems
              problems={problems}
              declared={new Set(tags.map(({ name }) => name))}
            />
          </Section>
        </div>
      )}
      {truncated && <p className="mt-4 text-meta text-ink-muted">{CUT}</p>}
    </>
  );
}
