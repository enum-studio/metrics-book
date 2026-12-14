ALTER TABLE "compiled_sql" ADD COLUMN "data_source" text;--> statement-breakpoint
ALTER TABLE "compiled_sql" ADD COLUMN "columns" text;--> statement-breakpoint
ALTER TABLE "compiled_sql" ADD COLUMN "mac" text;--> statement-breakpoint
ALTER TABLE "compiled_sql" ADD CONSTRAINT "compiled_sql_run_check" CHECK (("compiled_sql"."mac" is null or "compiled_sql"."mac" ~ '^[0-9a-f]{64}$') and ("compiled_sql"."columns" is null or octet_length("compiled_sql"."columns") <= 65536) and ("compiled_sql"."data_source" is null or char_length("compiled_sql"."data_source") between 1 and 200));
--> statement-breakpoint
-- The upsert replaces a row's SQL with its columns, data source and MAC.
GRANT UPDATE (utc_day, data_source, columns, mac) ON TABLE public.compiled_sql TO api_rw;
