import { z } from "zod";
import {
  type CatalogStamp,
  catalogStamp,
  metricNodeAttrs,
  nodeAttrs,
  shortName,
} from "./catalog-shapes.js";
import type { NodeRow } from "./lineage.js";
import { cutToSummary } from "./metric-links.js";

const summaryOf = (text: string | null) =>
  text === null ? null : cutToSummary(text);

/** Most catalog nodes one tree lists; past it the answer says it cut the list. */
export const TREE_LIMIT = 5000;
export const MODEL_PAGE_SIZE = 200;

export const TREE_MODELS_STATEMENT = `select id, name, label, layer, description, attrs, template,
       not exists (
         select 1 from unnest(datasets) as membership(name)
          where name is null or name <> all($1::text[])
       ) as can_describe_all
  from catalog_node
 where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
   and not (kind = 'report' and id <> all($2::text[]))
   and kind = 'dbt_model' and id not like 'template:%'
   and not (attrs @> '{"hidden": true}'::jsonb)
 order by case layer when 'staging' then 0 when 'intermediate' then 1 when 'mart' then 2 else 3 end,
          name collate "C", id collate "C"
 limit $3 offset $4`;

export type TreeModelRow = Pick<
  NodeRow,
  "id" | "name" | "label" | "layer" | "description" | "attrs" | "template"
> & { can_describe_all: boolean };

/**
 * $1 allowed datasets, $2 allowed reports, $3 limit. The project's own
 * metrics, datasets and terms (a dimension marked as a term among them), as
 * get_metric and search see them; the uninstalled template library and what
 * AML hides are left out, as search and get_dataset leave them out.
 */
export const TREE_STATEMENT = `with diagrams as materialized (
       select membership.parent_id as model_id, array_agg(diagram.id order by diagram.id) as ids
         from catalog_node diagram
         join catalog_edge membership on membership.child_id = diagram.id and membership.edge_type = 'contains'
        where diagram.kind = 'dataset' and diagram.id like 'dataset:%'
        group by membership.parent_id
     ), listed as materialized (
       select id, kind, name, label, dataset, attrs,
              case when kind = 'dimension' then
                (select parent_id from catalog_edge where child_id = catalog_node.id and edge_type = 'contains' limit 1)
              end as model_id
         from catalog_node
        where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
          and not (kind = 'report' and id <> all($2::text[]))
          and id not like 'template:%'
          and (kind in ('metric', 'dataset', 'term') or (kind = 'dimension' and attrs @> '{"term": true}'::jsonb))
          and not (attrs @> '{"hidden": true}'::jsonb)
        order by case kind when 'metric' then 0 when 'dataset' then 1 else 2 end, name collate "C", id
        limit $3
     )
     select listed.*, coalesce(diagrams.ids, '{}'::text[]) as diagram_ids,
            coalesce((
              select array_agg(distinct metric.dataset || '.' || metric.name order by metric.dataset || '.' || metric.name)
                from catalog_edge link
                join listed metric on metric.id = case when listed.kind = 'term' then link.parent_id else link.child_id end
               where metric.kind = 'metric'
                 and ((listed.kind = 'term' and link.child_id = listed.id and link.edge_type = 'related')
                   or (listed.kind = 'dimension' and link.parent_id = listed.id and link.edge_type = 'uses'))
            ), '{}'::text[]) as related_metrics
       from listed left join diagrams on diagrams.model_id = listed.model_id
      order by case kind when 'metric' then 0 when 'dataset' then 1 else 2 end, name collate "C", id`;

export type TreeRow = Pick<
  NodeRow,
  "id" | "kind" | "name" | "label" | "dataset" | "attrs"
> & {
  model_id: string | null;
  diagram_ids: string[];
  related_metrics: string[];
};

const node = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string().nullable(),
});
const treeMetric = z.object({
  name: z.string(),
  label: z.string().nullable(),
  /** Its name on tiles, chart labels and table headings; left out without one. */
  short_name: z.string().optional(),
  dataset: z.string(),
  /** The metric's endorsement signal: metrics carry no endorsed flag. */
  tier: z.string().nullable(),
  tags: z.array(z.string()).optional(),
  aliases: z.array(z.string().max(120)).max(16).optional(),
  summary: z.string().max(240).nullable().optional(),
  /** The metric's number format from AML, such as `[$€]#,##0.00`. */
  format: z.string().max(200).nullable().optional(),
});
const treeEdge = z.object({
  operator: z.enum(["sum", "product", "ratio", "influences"]),
  children: z.array(
    z.object({
      metric: z.string(),
      sign: z.union([z.literal(1), z.literal(-1)]),
    }),
  ),
});
export const treeAttrs = z.object({
  tree: z.array(treeEdge).default([]),
  tree_root: z.number().int().nonnegative().nullable().default(null),
});
export const catalogTree = z.object({
  bridge: z
    .object({
      roots: z.array(z.string()),
      edges: z.array(treeEdge.extend({ parent: z.string() })),
    })
    .nullable(),
  /** By name, then null: the metrics without exactly one domain: tag. */
  domains: z.array(
    z.object({ name: z.string().nullable(), metrics: z.array(treeMetric) }),
  ),
  datasets: z.array(node),
  models: z
    .array(
      node.extend({
        layer: z.string(),
        description: z.string().nullable(),
        materialization: z.string().nullable(),
        from_template: z.boolean(),
        project_path: z.string().optional(),
      }),
    )
    .optional(),
  next_model_offset: z.number().int().nonnegative().nullable().optional(),
  terms: z.array(
    node.extend({
      kind: z.enum(["term", "dimension"]),
      group: z.string().nullable().optional(),
      /** The folder it is listed in, as a metric's `domains` name is, or null. */
      domain: z.string().nullable().optional(),
      related_metrics: z.array(z.string()).optional(),
      aliases: z.array(z.string().max(120)).max(16),
      type: z.string().nullable(),
      summary: z.string().max(240).nullable(),
      defined_in: z.string().nullable(),
      model: node.nullable(),
      diagrams: z.array(node),
    }),
  ),
  truncated: z.boolean(),
  catalog: catalogStamp,
});
export type CatalogTree = z.infer<typeof catalogTree>;
/**
 * The tree with each listed metric's values date (`dataset.metric` to the
 * dataset date its values read on, else null), for a service that reads
 * values through the query service. Only an internal caller asks for it; the
 * wire answer never carries it.
 */
export type CatalogTreeWithDates = CatalogTree & {
  value_dates?: Record<string, string | null>;
};

/** Each listed metric's values date, from the rows the tree lists. */
export function treeValueDates(rows: readonly TreeRow[]) {
  const dates: Record<string, string | null> = {};
  for (const row of rows.slice(0, TREE_LIMIT)) {
    if (row.kind !== "metric" || row.dataset === null) continue;
    const parsed = metricNodeAttrs.safeParse(row.attrs);
    dates[`${row.dataset}.${row.name}`] = parsed.success
      ? (parsed.data.values?.date ?? null)
      : null;
  }
  return dates;
}

/**
 * The value of a metric's one tag of a family, else null. mb check is the one
 * validator of tags: a malformed one moves a metric, never fails the tree.
 */
export function catalogTag(
  attrs: unknown,
  family: "domain" | "tier" | "owner",
) {
  const [value, ...more] = nodeAttrs
    .parse(attrs)
    .tags.filter((tag) => tag.startsWith(`${family}:`))
    .map((tag) => tag.slice(family.length + 1));
  return more.length > 0 ? null : (value ?? null);
}

/** The tree of the rows TREE_STATEMENT read, at most TREE_LIMIT of them. */
export function catalogTreeAnswer(
  rows: TreeRow[],
  catalog: CatalogStamp,
  text: (value: string | null, id: string) => string | null,
): CatalogTree {
  const shown = rows.slice(0, TREE_LIMIT);
  const metrics = shown.filter((row) => row.kind === "metric");
  const visible = new Set(metrics.map((row) => row.name));
  const visibleReferences = new Set(
    metrics.flatMap((row) =>
      row.dataset === null ? [] : [`${row.dataset}.${row.name}`],
    ),
  );
  const roots = metrics
    .flatMap((row) => {
      const position = treeAttrs.parse(row.attrs).tree_root;
      return position === null ? [] : [{ name: row.name, position }];
    })
    .sort((left, right) => left.position - right.position)
    .map((row) => row.name);
  const edges = metrics.flatMap((row) =>
    treeAttrs
      .parse(row.attrs)
      .tree.filter((edge) =>
        edge.children.every((child) => visible.has(child.metric)),
      )
      .map((edge) => ({ parent: row.name, ...edge })),
  );
  const domains = Map.groupBy(
    shown.filter((row) => row.kind === "metric"),
    (row) => catalogTag(row.attrs, "domain"),
  );
  const nodes = (kinds: string[]) =>
    shown
      .filter((row) => kinds.includes(row.kind))
      .map(({ id, name, label }) => ({ id, name, label }));
  const datasets = nodes(["dataset"]);
  return catalogTree.parse({
    bridge: edges.length > 0 ? { roots, edges } : null,
    // The null domain last. Map keys are unique, so two nulls never meet.
    domains: [...domains]
      .sort(([left], [right]) =>
        right === null || (left !== null && left < right) ? -1 : 1,
      )
      .map(([name, metrics]) => ({
        name,
        metrics: metrics.map((row) => {
          const attrs = nodeAttrs.parse(row.attrs);
          return {
            name: row.name,
            label: row.label,
            // A name that holds a metric this reader may not see is left out,
            // as the aliases beside it are redacted.
            ...shortName(attrs, row.id, text),
            dataset: row.dataset,
            tier: catalogTag(row.attrs, "tier"),
            tags: attrs.tags,
            aliases: attrs.aliases
              .slice(0, 16)
              .map((alias) => text(alias, row.id)?.slice(0, 120)),
            summary: summaryOf(text(attrs.summary, row.id)),
            format: attrs.format?.slice(0, 200) ?? null,
          };
        }),
      })),
    datasets,
    terms: shown
      .filter((row) => row.kind === "term" || row.kind === "dimension")
      .map((row) => {
        const attrs = nodeAttrs.parse(row.attrs);
        return {
          id: row.id,
          name: row.name,
          label: row.label,
          kind: row.kind,
          // Only a term's file declares a folder.
          group: row.kind === "term" ? attrs.group : null,
          domain: attrs.domain,
          related_metrics: row.related_metrics.filter((metric) =>
            visibleReferences.has(metric),
          ),
          aliases: attrs.aliases
            .slice(0, 16)
            .map((alias) => text(alias, row.id)?.slice(0, 120)),
          type: attrs.type,
          summary: summaryOf(text(attrs.summary, row.id)),
          defined_in:
            row.kind === "term"
              ? attrs.path
              : row.id.replace(/^dimension:/, ""),
          model:
            row.kind === "dimension" && row.model_id !== null
              ? {
                  id: row.model_id,
                  name: row.model_id.replace(/^model:/, ""),
                  label: null,
                }
              : null,
          // Only datasets already admitted to this tree may name a diagram.
          diagrams: datasets.filter((dataset) =>
            row.diagram_ids.includes(dataset.id),
          ),
        };
      }),
    truncated: rows.length > TREE_LIMIT,
    catalog,
  });
}
