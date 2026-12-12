CREATE TABLE "compiled_sql" (
	"key" text NOT NULL,
	"compiler" text NOT NULL,
	"dataset" text NOT NULL,
	"aql" text NOT NULL,
	"input" jsonb,
	"semantic_source_digest" text NOT NULL,
	"utc_day" date NOT NULL,
	"sql" text NOT NULL,
	"used_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "compiled_sql_key_compiler_pk" PRIMARY KEY("key","compiler"),
	CONSTRAINT "compiled_sql_shape_check" CHECK ("compiled_sql"."key" ~ '^[0-9a-f]{64}$' and "compiled_sql"."semantic_source_digest" ~ '^[0-9a-f]{64}$' and char_length("compiled_sql"."compiler") between 1 and 200 and char_length("compiled_sql"."dataset") between 1 and 200),
	CONSTRAINT "compiled_sql_bytes_check" CHECK (octet_length("compiled_sql"."sql") <= 262144 and octet_length("compiled_sql"."aql") <= 65536 and ("compiled_sql"."input" is null or octet_length("compiled_sql"."input"::text) <= 65536))
);
--> statement-breakpoint
CREATE INDEX "compiled_sql_used_at_idx" ON "compiled_sql" USING btree ("used_at");--> statement-breakpoint
REVOKE ALL ON TABLE public.compiled_sql FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE public.compiled_sql TO api_rw;
--> statement-breakpoint
GRANT UPDATE (sql, used_at) ON TABLE public.compiled_sql TO api_rw;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.compiled_sql TO backup_reader;
