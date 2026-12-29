import { isListedForWords } from "./listed-for-words.js";

const datasetOf = (entry: unknown) =>
  typeof entry === "object" &&
  entry !== null &&
  "dataset" in entry &&
  typeof entry.dataset === "string"
    ? entry.dataset
    : undefined;

/**
 * The declared set bounds both browser query admission and preview downloads.
 * A hint's links read no data, and `visibleHint` decides them on their own.
 */
export function pageDatasets(value: unknown): string[] {
  if (Array.isArray(value))
    return [...new Set(value.flatMap(pageDatasets))].sort();
  if (typeof value !== "object" || value === null) return [];
  const direct = datasetOf(value);
  return [
    ...new Set([
      ...(direct === undefined ? [] : [direct]),
      ...("datasets" in value && Array.isArray(value.datasets)
        ? value.datasets.filter(
            (name): name is string => typeof name === "string",
          )
        : []),
      ...Object.entries(value)
        .filter(
          ([key]) =>
            key !== "code" &&
            key !== "hint_metrics" &&
            !isListedForWords(value, key),
        )
        .flatMap(([, entry]) => pageDatasets(entry)),
    ]),
  ].sort();
}
