import { namedReferences } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { treeQuery, type Tree } from "../api/catalog";

/**
 * A summary as plain text: a link to a metric reads as its words, and a
 * `[[key]]` as the metric's name, as on its own page. The api has already named a metric the reader may not see
 * "another metric", so what is left is theirs to read.
 */
export function shortText(
  text: string,
  label: (key: string) => string | null | undefined = () => undefined,
) {
  return namedReferences(text, label);
}

/**
 * A metric's name by its key, or by `dataset.metric`, from the catalog's list
 * of this reader.
 */
export function treeLabels(tree: Tree | undefined) {
  const labels = new Map(
    tree?.domains
      .flatMap((domain) => domain.metrics)
      .flatMap((metric) =>
        metric.label === null
          ? []
          : ([
              [`${metric.dataset}.${metric.name}`, metric.label],
              [metric.name, metric.label],
            ] as const),
      ),
  );
  return (key: string) => labels.get(key);
}

function Named({ text }: { text: string }) {
  const tree = useQuery(treeQuery);
  return shortText(text, treeLabels(tree.data));
}

/** A summary in a list or on a card. The catalog is read only for the name of a `[[key]]`. */
export function ShortText({ text }: { text: string }) {
  return text.includes("[[") ? <Named text={text} /> : shortText(text);
}
