import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Breadcrumbs, catalogCrumb } from "../../shell/page";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { LINK_CARD_TARGET, LinkCard } from "../../shell/link-card";
import { treeQuery, type Tree } from "../../api/catalog";
import { otherNames, title } from "./data";

type Term = Tree["terms"][number];

function byLetter(terms: readonly Term[]) {
  const sorted = [...terms].sort((left, right) =>
    title(left).localeCompare(title(right)),
  );
  const letters = new Map<string, Term[]>();
  for (const term of sorted) {
    const letter = title(term).charAt(0).toUpperCase();
    letters.set(letter, [...(letters.get(letter) ?? []), term]);
  }
  return [...letters];
}

export default function TermList() {
  const query = useQuery(treeQuery);
  if (query.isPending) return <Loading what="terms" />;
  if (query.error) return <ErrorState error={query.error} />;
  const trail = [catalogCrumb] as const;
  if (query.data.terms.length === 0)
    return (
      <>
        <Breadcrumbs trail={trail} />
        <h1 className="page-title">Terms</h1>
        <EmptyState title="No terms yet">
          Tag a field as a term in AML, or add a term file in terms/ through a
          pull request.
        </EmptyState>
      </>
    );
  const letters = byLetter(query.data.terms);
  return (
    <>
      <Breadcrumbs trail={trail} />
      <h1 className="page-title">Terms</h1>
      <p className="page-note">
        {query.data.terms.length}{" "}
        {query.data.terms.length === 1 ? "term" : "terms"}
      </p>
      <nav
        aria-label="Jump to a letter"
        className="mt-4 flex flex-wrap gap-x-2.5 gap-y-1 border-b border-border pb-3"
      >
        {letters.map(([letter]) => (
          <a
            key={letter}
            href={`#${letter}`}
            className="link pointer-coarse:inline-flex pointer-coarse:size-(--tap) pointer-coarse:items-center pointer-coarse:justify-center"
          >
            {letter}
          </a>
        ))}
      </nav>
      {letters.map(([letter, terms]) => (
        <section
          key={letter}
          id={letter}
          aria-label={letter}
          className="scroll-mt-4"
        >
          <h2 className="mt-5 mb-1 font-semibold text-ink-muted">{letter}</h2>
          <dl className="divide-y divide-border">
            {terms.map((term) => (
              <LinkCard
                key={term.id}
                className="-mx-2 grid gap-x-6 gap-y-0.5 px-2 py-2.5 md:grid-cols-[15rem_minmax(0,1fr)]"
              >
                <dt className="min-w-0">
                  <Link
                    to="/catalog/terms/$name"
                    params={{ name: term.id }}
                    className={`row-link font-medium ${LINK_CARD_TARGET}`}
                  >
                    {title(term)}
                  </Link>
                  {otherNames(term).length > 0 && (
                    <p className="mt-0.5 text-meta text-ink-muted">
                      Also called {otherNames(term).join(", ")}
                    </p>
                  )}
                </dt>
                <dd className="max-w-(--measure) text-ink-secondary">
                  {term.summary}
                </dd>
              </LinkCard>
            ))}
          </dl>
        </section>
      ))}
      {query.data.truncated && (
        <p className="mt-4 text-ink-muted">
          Not every term is listed here. Use search to find the rest.
        </p>
      )}
    </>
  );
}
