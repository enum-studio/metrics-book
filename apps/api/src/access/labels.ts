import type { AttributeValue } from "./authorize.js";

/**
 * A label's name, as `labels.yml` declares it (docs/decisions/labels.md). The
 * same pattern is the CHECK on `catalog_label.name`.
 */
export const LABEL_NAME = /^[a-z][a-z0-9_]{0,62}$/u;

/** An AML tag that is a label: `label:<name>`, the name spelt as declared. */
export const LABEL_TAG = /^label:[a-z][a-z0-9_]{0,62}$/u;

/**
 * Labels organize and never open or close a dataset, so no `label:` tag
 * reaches Cerbos. The reader rules decide on the declared `domain`,
 * `restricted` and `declared` attributes and read no tag, so dropping a label
 * changes no decision (docs/specs/2026-11-29-access-by-domain.md, decision 4).
 * Every other tag stays exactly as written, a malformed `label:` spelling
 * included, for a project's own rules.
 */
export function withoutLabelTags<T>(tags: T[]): T[] {
  return tags.filter((tag) => typeof tag !== "string" || !LABEL_TAG.test(tag));
}

/** The attributes Cerbos reads: `tags` without labels, every other key as is. */
export function accessAttributes(
  attr: Record<string, AttributeValue>,
): Record<string, AttributeValue> {
  const tags = attr.tags;
  return Array.isArray(tags) ? { ...attr, tags: withoutLabelTags(tags) } : attr;
}
