import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { treeQuery } from "../../api/catalog";
import { LINK_CARD_TARGET } from "../../shell/link-card";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { listSearch } from "../../url-state";
import { DefinitionRow } from "../definition-rows";
import { FolderList } from "../folder-list";
import { otherNames, termFolders, title } from "./data";
import { ShortText } from "../short-text";

/** Every term by folder, as the metrics are: what it means and what else people call it. */
export default function TermList() {
  const search = listSearch(useSearch({ strict: false }));
  const tree = useQuery(treeQuery);
  if (tree.isPending) return <Loading what="terms" />;
  if (tree.error) return <ErrorState error={tree.error} />;
  return (
    <FolderList
      to="/catalog/terms"
      title="Terms"
      what="term"
      domains={termFolders(tree.data.terms)}
      search={search}
      texts={(term) => [title(term), term.name, term.summary, ...term.aliases]}
      empty={
        <EmptyState title="No terms yet">
          Tag a field as a term in AML, or add a term file in terms/ through a
          pull request.
        </EmptyState>
      }
      truncated={tree.data.truncated}
    >
      {(term) => {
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
              others.length > 0 ? `Also called ${others.join(", ")}` : undefined
            }
          >
            {term.summary && <ShortText text={term.summary} />}
          </DefinitionRow>
        );
      }}
    </FolderList>
  );
}
