ALTER TABLE "catalog_node" ADD COLUMN "masking" jsonb GENERATED ALWAYS AS (case
      when kind in ('model', 'dimension', 'metric') or (kind = 'dbt_column' and attrs ? 'policy_tags')
      then json_object(
        'tags': attrs->'policy_tags',
        'unfit': attrs->'policy_tags_unfit',
        'measures': attrs->'measure_policy_tags',
        'measures_unfit': attrs->'measure_policy_tags_unfit',
        'measures_own': attrs->'measure_policy_tags_own',
        'own': attrs->'policy_tags_own',
        'fallback': attrs->'policy_tags_fallback'
        absent on null returning jsonb)
      end) STORED;--> statement-breakpoint
CREATE INDEX "catalog_edge_model_reads_idx" ON "catalog_edge" USING btree ("child_id","parent_id") WHERE "catalog_edge"."edge_type" = 'reads' and "catalog_edge"."child_id" like 'model:%' and "catalog_edge"."parent_id" like 'dbt_model:%';--> statement-breakpoint
CREATE INDEX "catalog_node_masking_idx" ON "catalog_node" USING btree ("id") WHERE "catalog_node"."masking" is not null;