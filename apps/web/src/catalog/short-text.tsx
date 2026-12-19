import { useQuery } from "@tanstack/react-query";
import { treeQuery } from "../api/catalog";
import { sentence } from "../shell/text";

/** A `[[key]]`, also one a list's 240-character cut left open. */
const LINK = /\[\[([^[\]\n]*)(?:\]\]|(?=[^[\]]*$))/gu;

/**
 * A summary as plain text: each metric link reads as the metric's name, as on
 * its own page. The api has already named a metric the reader may not see
 * "another metric", so what is left is theirs to read.
 */
export function shortText(
  text: string,
  label: (key: string) => string | null | undefined = () => undefined,
) {
  return text.replace(LINK, (_, key: string) => label(key) ?? sentence(key));
}

function Named({ text }: { text: string }) {
  const tree = useQuery(treeQuery);
  const labels = new Map(
    tree.data?.domains
      .flatMap((domain) => domain.metrics)
      .map((metric) => [metric.name, metric.label]),
  );
  return shortText(text, (key) => labels.get(key));
}

/** A summary in a list or on a card. The catalog is read only where it links. */
export function ShortText({ text }: { text: string }) {
  return text.includes("[[") ? <Named text={text} /> : text;
}
