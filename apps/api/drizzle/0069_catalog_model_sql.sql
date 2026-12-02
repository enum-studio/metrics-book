CREATE TABLE "catalog_model_sql" (
	"model_id" text PRIMARY KEY NOT NULL,
	"git_sha" text NOT NULL,
	"required_datasets" text[] NOT NULL,
	"public_demo" boolean NOT NULL,
	"compiled_reviewed" boolean NOT NULL,
	"raw_code" text,
	"compiled_code" text,
	CONSTRAINT "catalog_model_sql_sha_check" CHECK ("catalog_model_sql"."git_sha" ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'),
	CONSTRAINT "catalog_model_sql_scope_check" CHECK (cardinality("catalog_model_sql"."required_datasets") > 0 and array_position("catalog_model_sql"."required_datasets", null) is null),
	CONSTRAINT "catalog_model_sql_content_check" CHECK (("catalog_model_sql"."raw_code" is not null or "catalog_model_sql"."compiled_code" is not null) and ("catalog_model_sql"."raw_code" is null or (octet_length("catalog_model_sql"."raw_code")>=1 and octet_length("catalog_model_sql"."raw_code")<=65536)) and ("catalog_model_sql"."compiled_code" is null or (("catalog_model_sql"."public_demo" or "catalog_model_sql"."compiled_reviewed") and (octet_length("catalog_model_sql"."compiled_code")>=1 and octet_length("catalog_model_sql"."compiled_code")<=65536))))
);

--> statement-breakpoint
ALTER TABLE "catalog_model_sql" ADD CONSTRAINT "catalog_model_sql_model_id_catalog_node_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."catalog_node"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON TABLE public.catalog_model_sql FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE public.catalog_model_sql TO api_rw;
--> statement-breakpoint
GRANT INSERT ON TABLE public.catalog_model_sql TO jobs_rw;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.catalog_model_sql TO backup_reader;
