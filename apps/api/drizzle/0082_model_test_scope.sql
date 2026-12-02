CREATE TABLE "catalog_model_test_scope" (
	"model_id" text PRIMARY KEY NOT NULL,
	"sync_id" uuid NOT NULL,
	"datasets" text[] NOT NULL,
	CONSTRAINT "catalog_model_test_scope_model_check" CHECK (starts_with("catalog_model_test_scope"."model_id", 'dbt_model:')),
	CONSTRAINT "catalog_model_test_scope_datasets_check" CHECK (cardinality("catalog_model_test_scope"."datasets")>=1 and cardinality("catalog_model_test_scope"."datasets")<=128 and array_position("catalog_model_test_scope"."datasets",null) is null and octet_length("catalog_model_test_scope"."datasets"::text)<=8192)
);
--> statement-breakpoint
ALTER TABLE "catalog_model_test_scope" ADD CONSTRAINT "catalog_model_test_scope_model_id_catalog_node_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."catalog_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_model_test_scope" ADD CONSTRAINT "catalog_model_test_scope_sync_id_catalog_sync_id_fk" FOREIGN KEY ("sync_id") REFERENCES "public"."catalog_sync"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
REVOKE ALL ON public.catalog_model_test_scope FROM PUBLIC, api_rw, jobs_rw;
--> statement-breakpoint
GRANT SELECT ON public.catalog_model_test_scope TO api_rw;
--> statement-breakpoint
-- The catalog job replaces the scopes with the graph and the tests.
GRANT INSERT, DELETE ON public.catalog_model_test_scope TO jobs_rw;