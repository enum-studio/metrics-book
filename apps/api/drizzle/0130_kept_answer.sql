CREATE TABLE "kept_answer" (
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"compiler" text NOT NULL,
	"runs" text NOT NULL,
	"body" text NOT NULL,
	"mac" text NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"used_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "kept_answer_kind_key_compiler_pk" PRIMARY KEY("kind","key","compiler"),
	CONSTRAINT "kept_answer_shape_check" CHECK ("kept_answer"."kind" in ('header', 'rows') and "kept_answer"."key" ~ '^[0-9a-f]{64}$' and char_length("kept_answer"."compiler") between 1 and 200 and char_length("kept_answer"."runs") <= 8192 and "kept_answer"."mac" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "kept_answer_bytes_check" CHECK ("kept_answer"."bytes" >= 0 and "kept_answer"."bytes" <= 8388608 and octet_length("kept_answer"."body") <= 8388608)
);
--> statement-breakpoint
CREATE INDEX "kept_answer_used_at_idx" ON "kept_answer" USING btree ("used_at");--> statement-breakpoint
REVOKE ALL ON TABLE public.kept_answer FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE public.kept_answer TO api_rw;
--> statement-breakpoint
GRANT UPDATE (used_at) ON TABLE public.kept_answer TO api_rw;
--> statement-breakpoint
-- backup_reader reads every table the migrator makes (stack/postgres/init).
-- Backups leave the rows of both caches out, so pg_dump only locks them; and
-- these hold warehouse answers and compiled SQL, which no backup reads.
REVOKE SELECT ON TABLE public.kept_answer, public.compiled_sql FROM backup_reader;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.kept_answer TO backup_reader;
