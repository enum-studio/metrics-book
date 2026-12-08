CREATE TABLE "catalog_dbt_test_sql" (
	"test_id" text PRIMARY KEY NOT NULL,
	"git_sha" text NOT NULL,
	"required_datasets" text[] NOT NULL,
	"public_demo" boolean NOT NULL,
	"compiled_reviewed" boolean NOT NULL,
	"raw_code" text,
	"compiled_code" text,
	CONSTRAINT "catalog_dbt_test_sql_sha_check" CHECK ("catalog_dbt_test_sql"."git_sha" ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'),
	CONSTRAINT "catalog_dbt_test_sql_scope_check" CHECK (cardinality("catalog_dbt_test_sql"."required_datasets") > 0 and array_position("catalog_dbt_test_sql"."required_datasets", null) is null),
	CONSTRAINT "catalog_dbt_test_sql_content_check" CHECK (("catalog_dbt_test_sql"."raw_code" is not null or "catalog_dbt_test_sql"."compiled_code" is not null) and ("catalog_dbt_test_sql"."raw_code" is null or (octet_length("catalog_dbt_test_sql"."raw_code")>=1 and octet_length("catalog_dbt_test_sql"."raw_code")<=65536)) and ("catalog_dbt_test_sql"."compiled_code" is null or (("catalog_dbt_test_sql"."public_demo" or "catalog_dbt_test_sql"."compiled_reviewed") and (octet_length("catalog_dbt_test_sql"."compiled_code")>=1 and octet_length("catalog_dbt_test_sql"."compiled_code")<=65536))))
);
--> statement-breakpoint
ALTER TABLE "catalog_dbt_test" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "catalog_dbt_test_sql" ADD CONSTRAINT "catalog_dbt_test_sql_test_id_catalog_dbt_test_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."catalog_dbt_test"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_dbt_test" ADD CONSTRAINT "catalog_dbt_test_description_check" CHECK ("catalog_dbt_test"."description" is null or (char_length("catalog_dbt_test"."description")>=1 and char_length("catalog_dbt_test"."description")<=2000));--> statement-breakpoint
REVOKE ALL ON TABLE public.catalog_dbt_test_sql FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE public.catalog_dbt_test_sql TO api_rw;
--> statement-breakpoint
GRANT INSERT ON TABLE public.catalog_dbt_test_sql TO jobs_rw;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.catalog_dbt_test_sql TO backup_reader;
