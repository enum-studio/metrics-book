DELETE FROM "catalog_node" WHERE "kind" = 'policy_tag';--> statement-breakpoint
ALTER TABLE "catalog_node" DROP CONSTRAINT "catalog_node_policy_tags_check";--> statement-breakpoint
ALTER TABLE "catalog_node" DROP CONSTRAINT "catalog_node_policy_tag_check";--> statement-breakpoint
DROP FUNCTION catalog_policy_tag_keys(jsonb);--> statement-breakpoint
DROP FUNCTION catalog_policy_tag_maps(jsonb);--> statement-breakpoint
DROP FUNCTION catalog_policy_tag_names(jsonb);--> statement-breakpoint
ALTER TABLE "catalog_node" DROP CONSTRAINT "catalog_node_kind_check";--> statement-breakpoint
ALTER TABLE "catalog_node" ADD CONSTRAINT "catalog_node_kind_check" CHECK ("catalog_node"."kind" in ('source', 'resource', 'raw_table', 'raw_column', 'dbt_model', 'dbt_column', 'model', 'dimension', 'metric', 'dataset', 'relationship', 'term', 'report'));
