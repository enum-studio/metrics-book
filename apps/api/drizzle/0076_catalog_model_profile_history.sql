CREATE TABLE "catalog_model_profile_history" (
	"model_id" text NOT NULL,
	"publication_run_id" uuid NOT NULL,
	"synthetic" boolean NOT NULL,
	"measured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"datasets" text[] NOT NULL,
	"columns" text[] NOT NULL,
	"body" jsonb NOT NULL,
	CONSTRAINT "catalog_model_profile_history_pkey" PRIMARY KEY("model_id","publication_run_id"),
	CONSTRAINT "catalog_model_profile_history_model_check" CHECK ("catalog_model_profile_history"."model_id" ~ '^dbt_model:[a-z_][a-z0-9_]{0,127}$'),
	CONSTRAINT "catalog_model_profile_history_scope_check" CHECK ((cardinality("catalog_model_profile_history"."datasets")>=1 and cardinality("catalog_model_profile_history"."datasets")<=128) and (cardinality("catalog_model_profile_history"."columns")>=1 and cardinality("catalog_model_profile_history"."columns")<=12) and array_position("catalog_model_profile_history"."datasets",null) is null and array_position("catalog_model_profile_history"."columns",null) is null and octet_length("catalog_model_profile_history"."datasets"::text)<=8192 and octet_length("catalog_model_profile_history"."columns"::text)<=4096),
	CONSTRAINT "catalog_model_profile_history_body_check" CHECK (octet_length("catalog_model_profile_history"."body"::text)<=8192 and case when jsonb_typeof("catalog_model_profile_history"."body"->'columns')='array' then jsonb_typeof("catalog_model_profile_history"."body")='object' and "catalog_model_profile_history"."body" ?& array['row_count','sampled','sample_limit','columns'] and "catalog_model_profile_history"."body"-array['row_count','sampled','sample_limit','columns']='{}'::jsonb and jsonb_array_length("catalog_model_profile_history"."body"->'columns')=cardinality("catalog_model_profile_history"."columns") else false end)
);
--> statement-breakpoint
ALTER TABLE "catalog_model_profile" DROP CONSTRAINT "catalog_model_profile_body_check";
--> statement-breakpoint
ALTER TABLE "catalog_model_profile" ADD CONSTRAINT "catalog_model_profile_body_check" CHECK (octet_length("catalog_model_profile"."body"::text)<=8192 and case when jsonb_typeof("catalog_model_profile"."body"->'columns')='array' then jsonb_typeof("catalog_model_profile"."body")='object' and "catalog_model_profile"."body" ?& array['row_count','sampled','sample_limit','columns'] and "catalog_model_profile"."body"-array['row_count','sampled','sample_limit','columns']='{}'::jsonb and jsonb_array_length("catalog_model_profile"."body"->'columns')=cardinality("catalog_model_profile"."columns") else false end);
--> statement-breakpoint
REVOKE ALL ON public.catalog_model_profile_history FROM PUBLIC, api_rw, jobs_rw, backup_reader;
GRANT SELECT ON public.catalog_model_profile_history TO api_rw;
GRANT MAINTAIN ON public.catalog_model_profile_history TO backup_reader;
--> statement-breakpoint
INSERT INTO public.catalog_model_profile_history
  (model_id, publication_run_id, synthetic, measured_at, datasets, columns, body)
SELECT model_id, publication_run_id, synthetic, measured_at, datasets, columns, body
FROM public.catalog_model_profile;
--> statement-breakpoint
CREATE FUNCTION public.catalog_model_profile_retain() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO public.catalog_model_profile_history
    (model_id, publication_run_id, synthetic, measured_at, datasets, columns, body)
  VALUES (NEW.model_id, NEW.publication_run_id, NEW.synthetic, NEW.measured_at,
          NEW.datasets, NEW.columns, NEW.body)
  ON CONFLICT (model_id, publication_run_id) DO UPDATE
    SET synthetic=excluded.synthetic, measured_at=excluded.measured_at,
        datasets=excluded.datasets, columns=excluded.columns, body=excluded.body;

  -- Latest-profile upserts lock a single model row, serializing its retention.
  DELETE FROM public.catalog_model_profile_history stale
  WHERE stale.model_id=NEW.model_id AND stale.publication_run_id IN (
    SELECT publication_run_id FROM public.catalog_model_profile_history
    WHERE model_id=NEW.model_id
    ORDER BY measured_at DESC, publication_run_id DESC OFFSET 20
  );
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.catalog_model_profile_retain() FROM PUBLIC,api_rw,jobs_rw,backup_reader;
--> statement-breakpoint
CREATE TRIGGER catalog_model_profile_retain AFTER INSERT OR UPDATE
ON public.catalog_model_profile FOR EACH ROW
EXECUTE FUNCTION public.catalog_model_profile_retain();
