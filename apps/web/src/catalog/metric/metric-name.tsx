import { cutOutsideLinks } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { useContext, type ReactNode } from "react";
import { treeQuery, type Tree } from "../../api/catalog";
import { HintsDrawn, plainHint } from "../../pages/hint";
import { PreviewIdentity } from "../../pages/preview-context";
import { Explained } from "../../shell/explained";
import { sentence } from "../../shell/text";
import { treeLabels } from "../short-text";

type Named = {
  dataset: string;
  metric: string;
  /** Where no link is around it, the name is a button. */
  alone?: boolean;
  /** Its name, or the words a text links it by. */
  children: ReactNode;
};

/** Whether this is a page somebody can point at, as a (?) asks (hint.tsx). */
export const useExplains = () =>
  useContext(HintsDrawn) && useContext(PreviewIdentity) === undefined;

/**
 * The first sentence of a list's summary, as a page's own names get it from
 * the api. The list cuts a summary at 240 characters: a sentence that does not
 * end in it stops at a whole word.
 */
export function firstSentence(summary: string) {
  const whole = summary.length < 240;
  return cutOutsideLinks(summary.trim(), (text) => {
    const end = text.search(/[.!?](?:\s|$)/u);
    if (end >= 0) return text.slice(0, end + 1);
    return whole ? text : `${text.replace(/\s+\S*$/u, "")}…`;
  });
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
  const text = plainHint(firstSentence(found?.summary ?? ""), treeLabels(tree));
  // Without a sentence there is no box, and a short name still says the full one.
  if (text === "" && found?.label != null && found.label !== children)
    return <span title={found.label}>{children}</span>;
  return (
    <Explained
      alone={alone}
      meaning={
        text === ""
          ? undefined
          : {
              name:
                found?.label ??
                (typeof children === "string" ? children : sentence(metric)),
              text,
            }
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
