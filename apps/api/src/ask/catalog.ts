import { z } from "zod";
import { type FieldNode, type ListMetric, splitsOf } from "./list.js";

// The metrics and fields of the list, from the catalog's rows
// (docs/specs/2026-12-23-ask-in-search.md, decision 4). A metric of a dataset
// the reader may not query, and a hidden one, are not on it. A description,
// an alias and a definition are the only texts read: never the formula, an
// owner or a tag.

/** The columns of a `catalog_node` row the list reads. */
export type CatalogRow = {
  id: string;
  kind: string;
  name: string;
  label: string | null;
  description: string | null;
  dataset: string | null;
  datasets: readonly string[];
  attrs: unknown;
};

const strings = z.array(z.string()).catch([]);
const Metric = z.object({
  hidden: z.boolean().catch(false),
  short_name: z.string().nullable().catch(null),
  aliases: strings,
  definition_text: z.string().catch(""),
  values: z
    .object({
      date: z.string().optional(),
      breakdowns: z.record(z.string(), z.string()).optional(),
    })
    .catch({}),
});
const Field = z.object({
  hidden: z.boolean().catch(false),
  // The tags that protect a column, not the catalog's `tags` (terms, domains,
  // templates). One that cannot be read leaves the field out, never in.
  policy_tags: z.array(z.string()).default([]).catch(["unread"]),
  type: z.string().optional().catch(undefined),
});

/**
 * `text` gives a catalog text as this reader may read it, or null: an alias
 * that names what they may not see is left out, as search leaves it out, and a
 * label falls back to the name.
 */
export function catalogEntries(
  rows: readonly CatalogRow[],
  queryable: ReadonlySet<string>,
  text: (value: string, id: string) => string | null = (value) => value,
): { metrics: ListMetric[]; fields: Map<string, FieldNode> } {
  const fields = new Map<string, FieldNode>();
  for (const row of rows) {
    if (row.kind !== "dimension") continue;
    const field = row.id.slice("dimension:".length);
    const { hidden, policy_tags: tags, type } = Field.parse(row.attrs);
    fields.set(field, {
      label:
        (row.label === null ? null : text(row.label, row.id)) ??
        row.name.replaceAll("_", " "),
      datasets: row.datasets,
      hidden,
      tags,
      type,
    });
  }
  const metrics = rows.flatMap((row): ListMetric[] => {
    const { dataset } = row;
    if (row.kind !== "metric" || dataset === null || !queryable.has(dataset))
      return [];
    const attrs = Metric.parse(row.attrs);
    if (attrs.hidden) return [];
    const read = (value: string) => text(value, row.id);
    const shortName = attrs.short_name === null ? null : read(attrs.short_name);
    return [
      {
        dataset,
        name: row.name,
        label:
          (row.label === null ? null : read(row.label)) ??
          row.name.replaceAll("_", " "),
        shortName,
        alsoCalled: attrs.aliases.filter(
          (each) => each !== attrs.short_name && read(each) === each,
        ),
        definition: read(attrs.definition_text) ?? "",
        splits: splitsOf(
          {
            dataset,
            description: row.description ?? "",
            date: attrs.values.date,
            breakdowns: attrs.values.breakdowns,
          },
          fields,
        ),
        ...(attrs.values.date === undefined && { undated: true as const }),
      },
    ];
  });
  return { metrics, fields };
}
