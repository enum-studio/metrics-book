CREATE TABLE "catalog_model_preview" (
	"model_id" text PRIMARY KEY NOT NULL,
	"sync_id" uuid NOT NULL,
	"publication_run_id" uuid NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"datasets" text[] NOT NULL,
	"synthetic" boolean NOT NULL,
	"relation" jsonb NOT NULL,
	"body" jsonb NOT NULL,
	CONSTRAINT "catalog_model_preview_scope_check" CHECK ((cardinality("catalog_model_preview"."datasets")>=1 and cardinality("catalog_model_preview"."datasets")<=128) and array_position("catalog_model_preview"."datasets",null) is null and octet_length("catalog_model_preview"."datasets"::text)<=8192),
	CONSTRAINT "catalog_model_preview_body_check" CHECK (octet_length("catalog_model_preview"."body"::text)<=524288 and case when jsonb_typeof("catalog_model_preview"."body"->'columns')='array' and jsonb_typeof("catalog_model_preview"."body"->'rows')='array' then (jsonb_array_length("catalog_model_preview"."body"->'columns')>=1 and jsonb_array_length("catalog_model_preview"."body"->'columns')<=12) and jsonb_array_length("catalog_model_preview"."body"->'rows')<=50 else false end),
	CONSTRAINT "catalog_model_preview_relation_check" CHECK (jsonb_typeof("catalog_model_preview"."relation")='object' and octet_length("catalog_model_preview"."relation"::text)<=4096)
);

--> statement-breakpoint
ALTER TABLE "catalog_model_preview" ADD CONSTRAINT "catalog_model_preview_model_id_catalog_node_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."catalog_node"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "catalog_model_preview" ADD CONSTRAINT "catalog_model_preview_sync_id_catalog_sync_id_fk" FOREIGN KEY ("sync_id") REFERENCES "public"."catalog_sync"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "catalog_model_preview" ADD CONSTRAINT "catalog_model_preview_publication_run_id_run_id_fk" FOREIGN KEY ("publication_run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON public.catalog_model_preview FROM PUBLIC, api_rw, jobs_rw, backup_reader;
GRANT SELECT ON public.catalog_model_preview TO api_rw;
GRANT INSERT ON public.catalog_model_preview TO jobs_rw;
GRANT SELECT(model_id,sync_id,publication_run_id,datasets,synthetic,relation) ON public.catalog_model_preview TO jobs_rw;
GRANT MAINTAIN ON public.catalog_model_preview TO backup_reader;
