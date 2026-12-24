/**
 * The policy tags a column carries, as SQL over a `catalog_node` row: the ones
 * its YAML declares and the ones of each dimension that reads it. A query puts
 * a dimension's tags on every column it reads (query-masking.ts), so whatever
 * else shows a column follows them too. `key` is the attribute of both nodes:
 * the tags, or the tags whose mask does not fit the type. The columns are read
 * by their name in the row, so the statement keeps `catalog_node` as its name.
 */
export const carried = (key: "policy_tags" | "policy_tags_unfit") =>
  `(coalesce(catalog_node.attrs->'${key}', '[]'::jsonb)
            || coalesce((
              select jsonb_agg(tag.name)
                from catalog_edge edge
                join catalog_node dimension
                  on dimension.id = edge.child_id and dimension.kind = 'dimension'
               cross join lateral jsonb_array_elements(
                 coalesce(dimension.attrs->'${key}', '[]'::jsonb)) as tag(name)
               where edge.edge_type = 'reads' and edge.parent_id = catalog_node.id
            ), '[]'::jsonb))`;
