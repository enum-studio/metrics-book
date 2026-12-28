import { useQuery } from "@tanstack/react-query";
import type { LinkOptions } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { treeQuery } from "../../api/catalog";
import { plainHint } from "../../pages/hint";
import { Explained } from "../../shell/explained";
import { firstSentence, useExplains } from "../metric/metric-name";
import { labelOf, title } from "./data";

const PAGE = "/catalog/terms/";

/** The term an address in the app opens, by the id or the name it was written with. */
export function termOf(href: string): string | undefined {
  if (!href.startsWith(PAGE)) return undefined;
  const written = href.slice(PAGE.length).replace(/[?#].*$/u, "");
  try {
    return decodeURIComponent(written);
  } catch {
    return undefined;
  }
}

/** The term a looked-up link opens, if it opens one. */
export function termIn({ to, params }: LinkOptions): string | undefined {
  if (to !== "/catalog/terms/$name") return undefined;
  const name: unknown =
    typeof params === "object" ? Reflect.get(params, "name") : undefined;
  return typeof name === "string" ? name : undefined;
}

/**
 * A term's name inside its link, with the first sentence of its definition, as
 * a metric's name has (metric-name.tsx). The sentence is the one the catalog's
 * list has for this reader: a term they may not see, and one without a
 * definition, is the plain link.
 */
export function TermName({
  term,
  children,
}: {
  /** Its id or its name; undefined for a link to anything else. */
  term: string | undefined;
  children: ReactNode;
}) {
  const explains = useExplains() && term !== undefined;
  const { data: tree } = useQuery(
    explains ? treeQuery : { ...treeQuery, enabled: false },
  );
  const found = explains
    ? (tree?.terms.find(({ id }) => id === term) ??
      tree?.terms.find(({ name }) => name === term))
    : undefined;
  const text =
    tree === undefined
      ? ""
      : plainHint(firstSentence(found?.summary ?? ""), labelOf(tree));
  return (
    <Explained
      meaning={
        found === undefined || text === ""
          ? undefined
          : { name: title(found), text }
      }
    >
      {children}
    </Explained>
  );
}
