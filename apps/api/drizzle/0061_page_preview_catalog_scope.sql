CREATE TABLE "page_preview_catalog_scope" (
	"token_digest" "bytea" PRIMARY KEY NOT NULL,
	"catalog_datasets" text[] NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "page_preview_catalog_scope_digest_check" CHECK (octet_length("page_preview_catalog_scope"."token_digest")=32),
	CONSTRAINT "page_preview_catalog_scope_datasets_check" CHECK (cardinality("page_preview_catalog_scope"."catalog_datasets")<=4096 and octet_length("page_preview_catalog_scope"."catalog_datasets"::text)<=262144)
);

--> statement-breakpoint
ALTER TABLE "page_preview" ADD COLUMN "catalog_datasets" text[];
--> statement-breakpoint
CREATE INDEX "page_preview_catalog_scope_expiry" ON "page_preview_catalog_scope" USING btree ("expires_at");
--> statement-breakpoint
ALTER TABLE "page_preview" ADD CONSTRAINT "page_preview_catalog_datasets_check" CHECK (cardinality("page_preview"."catalog_datasets")<=4096 and octet_length("page_preview"."catalog_datasets"::text)<=262144);
--> statement-breakpoint
REVOKE ALL ON public.page_preview_catalog_scope FROM PUBLIC, api_rw, jobs_rw, backup_reader;
GRANT SELECT(token_digest,catalog_datasets) ON public.page_preview_catalog_scope TO jobs_rw;
GRANT MAINTAIN ON public.page_preview_catalog_scope TO backup_reader;
--> statement-breakpoint
-- Bare dataset names require describe. record:, query: and attachment: receipts bind governed record reads.
CREATE FUNCTION public.page_preview_observe_catalog(target bytea, names text[], expiry timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF expiry < clock_timestamp() - interval '1 minute' OR expiry > clock_timestamp() + interval '11 minutes' THEN
    RAISE EXCEPTION 'preview_catalog_expiry' USING ERRCODE='22023';
  END IF;
  DELETE FROM public.page_preview_catalog_scope WHERE expires_at < clock_timestamp() - interval '30 minutes';
  INSERT INTO public.page_preview_catalog_scope AS seen(token_digest,catalog_datasets,expires_at)
    VALUES(target,names,expiry)
  ON CONFLICT(token_digest) DO UPDATE SET
    catalog_datasets=ARRAY(SELECT DISTINCT name FROM unnest(seen.catalog_datasets || excluded.catalog_datasets) name ORDER BY name)
    WHERE NOT excluded.catalog_datasets <@ seen.catalog_datasets;
END $$;
REVOKE ALL ON FUNCTION public.page_preview_observe_catalog(bytea,text[],timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.page_preview_observe_catalog(bytea,text[],timestamptz) TO api_rw;
