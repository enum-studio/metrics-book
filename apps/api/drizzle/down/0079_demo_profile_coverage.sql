DROP TABLE public.catalog_demo_profile_binding;
--> statement-breakpoint
DELETE FROM public.catalog_model_profile
WHERE synthetic AND (model_id LIKE 'raw_table:%' OR cardinality(columns)>12
  OR octet_length(columns::text)>4096 OR octet_length(body::text)>8192);
--> statement-breakpoint
DELETE FROM public.catalog_model_profile_history
WHERE synthetic AND (model_id LIKE 'raw_table:%' OR cardinality(columns)>12
  OR octet_length(columns::text)>4096 OR octet_length(body::text)>8192);
--> statement-breakpoint
DELETE FROM public.job_request WHERE job='model_profiles' AND strpos(args->>'model_name','.')>0;
--> statement-breakpoint
ALTER TABLE "catalog_model_profile" DROP CONSTRAINT "catalog_model_profile_model_check";
--> statement-breakpoint
ALTER TABLE "catalog_model_profile" DROP CONSTRAINT "catalog_model_profile_scope_check";
--> statement-breakpoint
ALTER TABLE "catalog_model_profile" DROP CONSTRAINT "catalog_model_profile_body_check";
--> statement-breakpoint
ALTER TABLE "catalog_model_profile_history" DROP CONSTRAINT "catalog_model_profile_history_model_check";
--> statement-breakpoint
ALTER TABLE "catalog_model_profile_history" DROP CONSTRAINT "catalog_model_profile_history_scope_check";
--> statement-breakpoint
ALTER TABLE "catalog_model_profile_history" DROP CONSTRAINT "catalog_model_profile_history_body_check";
--> statement-breakpoint
ALTER TABLE "job_request" DROP CONSTRAINT "job_request_model_profile_args_check";
--> statement-breakpoint
ALTER TABLE "catalog_model_profile" ADD CONSTRAINT "catalog_model_profile_model_check" CHECK ("catalog_model_profile"."model_id" ~ '^dbt_model:[a-z_][a-z0-9_]{0,127}$');
--> statement-breakpoint
ALTER TABLE "catalog_model_profile" ADD CONSTRAINT "catalog_model_profile_scope_check" CHECK ((cardinality("catalog_model_profile"."datasets")>=1 and cardinality("catalog_model_profile"."datasets")<=128) and (cardinality("catalog_model_profile"."columns")>=1 and cardinality("catalog_model_profile"."columns")<=12) and array_position("catalog_model_profile"."datasets",null) is null and array_position("catalog_model_profile"."columns",null) is null and octet_length("catalog_model_profile"."datasets"::text)<=8192 and octet_length("catalog_model_profile"."columns"::text)<=4096);
--> statement-breakpoint
ALTER TABLE "catalog_model_profile" ADD CONSTRAINT "catalog_model_profile_body_check" CHECK (octet_length("catalog_model_profile"."body"::text)<=8192 and case when jsonb_typeof("catalog_model_profile"."body"->'columns')='array' then jsonb_typeof("catalog_model_profile"."body")='object' and "catalog_model_profile"."body" ?& array['row_count','sampled','sample_limit','columns'] and "catalog_model_profile"."body"-array['row_count','sampled','sample_limit','columns']='{}'::jsonb and jsonb_array_length("catalog_model_profile"."body"->'columns')=cardinality("catalog_model_profile"."columns") else false end);
--> statement-breakpoint
ALTER TABLE "catalog_model_profile_history" ADD CONSTRAINT "catalog_model_profile_history_model_check" CHECK ("catalog_model_profile_history"."model_id" ~ '^dbt_model:[a-z_][a-z0-9_]{0,127}$');
--> statement-breakpoint
ALTER TABLE "catalog_model_profile_history" ADD CONSTRAINT "catalog_model_profile_history_scope_check" CHECK ((cardinality("catalog_model_profile_history"."datasets")>=1 and cardinality("catalog_model_profile_history"."datasets")<=128) and (cardinality("catalog_model_profile_history"."columns")>=1 and cardinality("catalog_model_profile_history"."columns")<=12) and array_position("catalog_model_profile_history"."datasets",null) is null and array_position("catalog_model_profile_history"."columns",null) is null and octet_length("catalog_model_profile_history"."datasets"::text)<=8192 and octet_length("catalog_model_profile_history"."columns"::text)<=4096);
--> statement-breakpoint
ALTER TABLE "catalog_model_profile_history" ADD CONSTRAINT "catalog_model_profile_history_body_check" CHECK (octet_length("catalog_model_profile_history"."body"::text)<=8192 and case when jsonb_typeof("catalog_model_profile_history"."body"->'columns')='array' then jsonb_typeof("catalog_model_profile_history"."body")='object' and "catalog_model_profile_history"."body" ?& array['row_count','sampled','sample_limit','columns'] and "catalog_model_profile_history"."body"-array['row_count','sampled','sample_limit','columns']='{}'::jsonb and jsonb_array_length("catalog_model_profile_history"."body"->'columns')=cardinality("catalog_model_profile_history"."columns") else false end);
--> statement-breakpoint
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_model_profile_args_check" CHECK ("job_request"."job"<>'model_profiles' or coalesce("job_request"."trigger" in ('manual','schedule') and jsonb_typeof("job_request"."args")='object' and "job_request"."args" ?& array['model_name','publication_run_id','sync_id'] and "job_request"."args"-array['model_name','publication_run_id','sync_id']='{}'::jsonb and "job_request"."args"->>'model_name' ~ '^[a-z_][a-z0-9_]{0,127}$' and "job_request"."args"->>'publication_run_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' and "job_request"."args"->>'sync_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',false));
