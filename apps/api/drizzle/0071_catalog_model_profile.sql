CREATE TABLE "catalog_model_profile" (
	"model_id" text PRIMARY KEY NOT NULL,
	"publication_run_id" uuid NOT NULL,
	"synthetic" boolean NOT NULL,
	"measured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"datasets" text[] NOT NULL,
	"columns" text[] NOT NULL,
	"body" jsonb NOT NULL,
	CONSTRAINT "catalog_model_profile_model_check" CHECK ("catalog_model_profile"."model_id" ~ '^dbt_model:[a-z_][a-z0-9_]{0,127}$'),
	CONSTRAINT "catalog_model_profile_scope_check" CHECK ((cardinality("catalog_model_profile"."datasets")>=1 and cardinality("catalog_model_profile"."datasets")<=128) and (cardinality("catalog_model_profile"."columns")>=1 and cardinality("catalog_model_profile"."columns")<=12) and array_position("catalog_model_profile"."datasets",null) is null and array_position("catalog_model_profile"."columns",null) is null and octet_length("catalog_model_profile"."datasets"::text)<=8192 and octet_length("catalog_model_profile"."columns"::text)<=4096),
	CONSTRAINT "catalog_model_profile_body_check" CHECK (octet_length("catalog_model_profile"."body"::text)<=4096 and case when jsonb_typeof("catalog_model_profile"."body"->'columns')='array' then jsonb_typeof("catalog_model_profile"."body")='object' and "catalog_model_profile"."body" ?& array['row_count','sampled','sample_limit','columns'] and "catalog_model_profile"."body"-array['row_count','sampled','sample_limit','columns']='{}'::jsonb and jsonb_array_length("catalog_model_profile"."body"->'columns')=cardinality("catalog_model_profile"."columns") else false end)
);

--> statement-breakpoint
CREATE UNIQUE INDEX "job_request_pending_model_profile_uidx" ON "job_request" USING btree ("job") WHERE "job_request"."job"='model_profiles' and "job_request"."completed_at" is null;
--> statement-breakpoint
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_model_profile_args_check" CHECK ("job_request"."job"<>'model_profiles' or coalesce("job_request"."trigger" in ('manual','schedule') and jsonb_typeof("job_request"."args")='object' and "job_request"."args" ?& array['model_name','publication_run_id','sync_id'] and "job_request"."args"-array['model_name','publication_run_id','sync_id']='{}'::jsonb and "job_request"."args"->>'model_name' ~ '^[a-z_][a-z0-9_]{0,127}$' and "job_request"."args"->>'publication_run_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' and "job_request"."args"->>'sync_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',false));
--> statement-breakpoint
REVOKE ALL ON public.catalog_model_profile FROM PUBLIC, api_rw, jobs_rw, backup_reader;
GRANT SELECT ON public.catalog_model_profile TO api_rw;
GRANT SELECT, INSERT, UPDATE ON public.catalog_model_profile TO jobs_rw;
GRANT MAINTAIN ON public.catalog_model_profile TO backup_reader;
