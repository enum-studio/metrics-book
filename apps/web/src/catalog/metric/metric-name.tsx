import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { treeQuery, type Tree } from "../../api/catalog";
import { HintsDrawn } from "../../pages/hint";
import { PreviewIdentity } from "../../pages/preview-context";
import { Explained } from "../../shell/explained";

type Named = { dataset: string; metric: string; children: string };

/** Whether this is a page somebody can point at, as a (?) asks (hint.tsx). */
const useExplains = () =>
  useContext(HintsDrawn) && useContext(PreviewIdentity) === undefined;

/**
 * A metric's name inside its link, with the sentence the catalog's own list
 * has for this reader.
 */
export function MetricName({
  tree,
  dataset,
  metric,
  children,
}: Named & { tree: Tree | undefined }) {
  const explains = useExplains();
  const found = explains
    ? tree?.domains
        .flatMap((domain) => domain.metrics)
        .find((each) => each.dataset === dataset && each.name === metric)
    : undefined;
  const text = found?.summary?.trim() ?? "";
  return (
    <Explained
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
