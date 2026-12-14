import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { treeQuery } from "../../api/catalog";
import { LINK_CARD_TARGET } from "../../shell/link-card";
import { Breadcrumbs, catalogCrumb } from "../../shell/page";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { termsSearch } from "../../url-state";
import { DefinitionRow, DefinitionRows } from "../definition-rows";
import { ListFilter, matches } from "../list-filter";
import { counted } from "../metrics";
import { otherNames, title } from "./data";

/** Every term by name, one row each: what it means and what else people call it. */
export default function TermList() {
  const { q } = termsSearch(useSearch({ strict: false }));
  const query = useQuery(treeQuery);
  if (query.isPending) return <Loading what="terms" />;
  if (query.error) return <ErrorState error={query.error} />;
  const { terms, truncated } = query.data;
  const shown = terms
    .filter((term) =>
      matches(q, [title(term), term.name, term.summary, ...term.aliases]),
    )
    .sort((left, right) => title(left).localeCompare(title(right)));
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">Terms</h1>
      {terms.length === 0 ? (
        <EmptyState title="No terms yet">
          Tag a field as a term in AML, or add a term file in terms/ through a
          pull request.
        </EmptyState>
      ) : (
        <>
          <p className="page-note" role="status">
            {shown.length === terms.length
              ? counted(terms.length, "term")
              : `${String(shown.length)} of ${counted(terms.length, "term")}`}
          </p>
          <div className="my-4">
            <ListFilter to="/catalog/terms" q={q} label="Find a term" />
          </div>
          {shown.length === 0 ? (
            <EmptyState title="No term matches">Try another word.</EmptyState>
          ) : (
            <DefinitionRows label="Terms">
              {shown.map((term) => {
                const others = otherNames(term);
                return (
                  <DefinitionRow
                    key={term.id}
                    name={
                      <Link
                        to="/catalog/terms/$name"
                        params={{ name: term.id }}
                        className={LINK_CARD_TARGET}
                      >
                        {title(term)}
                      </Link>
                    }
                    note={
                      others.length > 0
                        ? `Also called ${others.join(", ")}`
                        : undefined
                    }
                  >
                    {term.summary}
                  </DefinitionRow>
                );
              })}
            </DefinitionRows>
          )}
        </>
      )}
      {truncated && (
        <p className="mt-4 text-ink-muted">
          Not every term is listed here. Use search to find the rest.
        </p>
      )}
    </>
  );
}
