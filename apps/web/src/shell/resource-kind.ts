/**
 * The resources a person can save, read and ask about
 * (docs/specs/2026-11-30-saved-usage-questions-adoption.md). The `target` of a
 * resource is its bare name as the api names it: `dataset.metric` for a
 * metric, the page path, `x.html` for a report, and the catalog name for a
 * dataset, dbt model, source or term.
 */
export type ResourceKind =
  "metric" | "dataset" | "model" | "source" | "page" | "report" | "term";

/** The kinds a question can sit on (spec S3). */
export const QUESTION_KINDS: ReadonlySet<ResourceKind> = new Set([
  "metric",
  "dataset",
  "page",
  "report",
]);

/** The kinds whose usage is counted (spec S2). */
export const USAGE_KINDS: ReadonlySet<ResourceKind> = new Set([
  "metric",
  "dataset",
  "model",
  "source",
  "page",
  "report",
]);

export type ResourceRef = {
  kind: ResourceKind;
  target: string;
  /** The readable name, for labels such as "Saved Net sales in Board pack". */
  label: string;
};
