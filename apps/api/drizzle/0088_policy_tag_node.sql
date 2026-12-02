-- Masking reads a node's policy_tags, so each must be a tag name: an array of
-- strings matching the policy_tag name rule. A function, since a CHECK holds
-- no subquery; the cases keep jsonb_array_elements and the match from meeting
-- a value they cannot read.
CREATE FUNCTION catalog_policy_tag_names(tags jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, public AS $$
  select case when jsonb_typeof(tags) <> 'array' then false else not exists (
    select 1 from jsonb_array_elements(tags) as tag
     where case when jsonb_typeof(tag) = 'string'
       then (tag #>> '{}') !~ '^[a-z][a-z0-9_]{0,62}$' else true end
  ) end
$$;--> statement-breakpoint
-- measure_policy_tags, measure_policy_tags_unfit and measure_policy_tags_own
-- map each measure to such an array, policy_tags_own is one; declassified
-- maps each dropped tag to its reason. Each function pins its search_path and
-- names its peer by schema: pg_restore runs with an empty search_path.
CREATE FUNCTION catalog_policy_tag_maps(tags jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, public AS $$
  select case when jsonb_typeof(tags) <> 'object' then false else not exists (
    select 1 from jsonb_each(tags) as entry(measure, names)
     where not public.catalog_policy_tag_names(names)
  ) end
$$;--> statement-breakpoint
CREATE FUNCTION catalog_policy_tag_keys(tags jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, public AS $$
  select case when jsonb_typeof(tags) <> 'object' then false else not exists (
    select 1 from jsonb_object_keys(tags) as tag where tag !~ '^[a-z][a-z0-9_]{0,62}$'
  ) end
$$;--> statement-breakpoint
ALTER TABLE "catalog_node" DROP CONSTRAINT "catalog_node_kind_check";--> statement-breakpoint
ALTER TABLE "catalog_node" ADD CONSTRAINT "catalog_node_policy_tag_check" CHECK ("catalog_node"."kind" <> 'policy_tag' or coalesce(("catalog_node"."name" ~ '^[a-z][a-z0-9_]{0,62}$' and "catalog_node"."attrs"->>'name' = "catalog_node"."name" and "catalog_node"."dataset" is null and cardinality("catalog_node"."datasets") = 0 and jsonb_typeof("catalog_node"."attrs"->'mask') = 'string' and "catalog_node"."attrs"->>'mask' in ('sha256', 'sha256_number', 'round', 'null', 'constant', 'deny', 'last4', 'year') and case when "catalog_node"."attrs"->>'mask' = 'round' then case when jsonb_typeof("catalog_node"."attrs"->'round_step') = 'number' then ("catalog_node"."attrs"->>'round_step')::numeric > 0 and ("catalog_node"."attrs"->>'round_step')::numeric = trunc(("catalog_node"."attrs"->>'round_step')::numeric) else false end else not ("catalog_node"."attrs" ? 'round_step') end and "catalog_node"."attrs"->>'aggregates' in ('allowed', 'count_only', 'deny') and ("catalog_node"."attrs"->>'mask' <> 'deny' or "catalog_node"."attrs"->>'aggregates' = 'deny') and jsonb_typeof("catalog_node"."attrs"->'description') = 'string' and jsonb_typeof("catalog_node"."attrs"->'applies_when') = 'string' and jsonb_typeof("catalog_node"."attrs"->'examples') = 'array'), false));--> statement-breakpoint
ALTER TABLE "catalog_node" ADD CONSTRAINT "catalog_node_policy_tags_check" CHECK (coalesce((not ("catalog_node"."attrs" ? 'policy_tags') or catalog_policy_tag_names("catalog_node"."attrs"->'policy_tags')) and (not ("catalog_node"."attrs" ? 'policy_tags_unfit') or catalog_policy_tag_names("catalog_node"."attrs"->'policy_tags_unfit')) and (not ("catalog_node"."attrs" ? 'measure_policy_tags') or catalog_policy_tag_maps("catalog_node"."attrs"->'measure_policy_tags')) and (not ("catalog_node"."attrs" ? 'measure_policy_tags_unfit') or catalog_policy_tag_maps("catalog_node"."attrs"->'measure_policy_tags_unfit')) and (not ("catalog_node"."attrs" ? 'measure_policy_tags_own') or catalog_policy_tag_maps("catalog_node"."attrs"->'measure_policy_tags_own')) and (not ("catalog_node"."attrs" ? 'policy_tags_own') or catalog_policy_tag_names("catalog_node"."attrs"->'policy_tags_own')) and (not ("catalog_node"."attrs" ? 'declassified') or catalog_policy_tag_keys("catalog_node"."attrs"->'declassified')), false));--> statement-breakpoint
ALTER TABLE "catalog_node" ADD CONSTRAINT "catalog_node_kind_check" CHECK ("catalog_node"."kind" in ('source', 'resource', 'raw_table', 'raw_column', 'dbt_model', 'dbt_column', 'model', 'dimension', 'metric', 'dataset', 'relationship', 'term', 'report', 'policy_tag'));