import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { treeQuery, type Tree } from "../../api/catalog";
import { HintsDrawn } from "../../pages/hint";
import { PreviewIdentity } from "../../pages/preview-context";
import { Explained } from "../../shell/explained";
import { shortText } from "../short-text";

type Named = {
  dataset: string;
  metric: string;
  /** Where no link is around it, the name is a button. */
  alone?: boolean;
  children: string;
};

/** Whether this is a page somebody can point at, as a (?) asks (hint.tsx). */
const useExplains = () =>
  useContext(HintsDrawn) && useContext(PreviewIdentity) === undefined;

/**
 * The first sentence of a list's summary, as a page's own names get it from
 * the api. The list cuts a summary at 240 characters: a sentence that does not
 * end in it stops at a whole word.
 */
export function firstSentence(summary: string) {
  const text = summary.trim();
  const end = text.search(/[.!?](?:\s|$)/u);
  if (end >= 0) return text.slice(0, end + 1);
  return summary.length < 240 ? text : `${text.replace(/\s+\S*$/u, "")}…`;
}

/**
 * A metric's name inside its link, with the sentence the catalog's own list
 * has for this reader.
 */
export function MetricName({
  tree,
  dataset,
  metric,
  alone,
  children,
}: Named & { tree: Tree | undefined }) {
  const explains = useExplains();
  const found = explains
    ? tree?.domains
        .flatMap((domain) => domain.metrics)
        .find((each) => each.dataset === dataset && each.name === metric)
    : undefined;
  const text = shortText(
    firstSentence(found?.summary ?? ""),
    (key) =>
      tree?.domains
        .flatMap((domain) => domain.metrics)
        .find((each) => each.name === key)?.label,
  );
  // Without a sentence there is no box, and a short name still says the full one.
  if (text === "" && found?.label != null && found.label !== children)
    return <span title={found.label}>{children}</span>;
  return (
    <Explained
      alone={alone}
      meaning={
        text === "" ? undefined : { name: found?.label ?? children, text }
      }
    >
      {children}
    </Explained>
  );
}

/**
 * The same on a screen that does not hold the catalog's list, whose own answer
 * names metrics and does not say what they are. The app reads the list once.
 */
export function CatalogMetricName(named: Named) {
  const explains = useExplains();
  const tree = useQuery(
    explains ? treeQuery : { ...treeQuery, enabled: false },
  );
  return <MetricName {...named} tree={tree.data} />;
}
