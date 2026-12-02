CREATE TABLE "catalog_dbt_test" (
	"id" text PRIMARY KEY NOT NULL,
	"model_id" text NOT NULL,
	"column_name" text,
	"test_name" text NOT NULL,
	"namespace" text,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"arguments" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "catalog_dbt_test_kind_check" CHECK ("catalog_dbt_test"."kind" in ('generic', 'singular')),
	CONSTRAINT "catalog_dbt_test_severity_check" CHECK ("catalog_dbt_test"."severity" in ('error', 'warn'))
);
--> statement-breakpoint
CREATE TABLE "dbt_test_result" (
	"run_id" uuid NOT NULL,
	"test_id" text NOT NULL,
	"model_id" text NOT NULL,
	"status" text NOT NULL,
	"failures" integer,
	"message" text,
	"execution_ms" integer NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dbt_test_result_pkey" PRIMARY KEY("run_id","test_id"),
	CONSTRAINT "dbt_test_result_status_check" CHECK ("dbt_test_result"."status" in ('pass', 'warn', 'fail', 'error', 'skipped')),
	CONSTRAINT "dbt_test_result_failures_check" CHECK ("dbt_test_result"."failures" >= 0),
	CONSTRAINT "dbt_test_result_message_check" CHECK (char_length("dbt_test_result"."message") <= 500),
	CONSTRAINT "dbt_test_result_execution_ms_check" CHECK ("dbt_test_result"."execution_ms" >= 0)
);
--> statement-breakpoint
ALTER TABLE "dbt_test_result" ADD CONSTRAINT "dbt_test_result_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "catalog_dbt_test_model_id_idx" ON "catalog_dbt_test" USING btree ("model_id");--> statement-breakpoint
CREATE INDEX "dbt_test_result_test_id_recorded_at_idx" ON "dbt_test_result" USING btree ("test_id","recorded_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "dbt_test_result_model_id_recorded_at_idx" ON "dbt_test_result" USING btree ("model_id","recorded_at" DESC NULLS LAST);
--> statement-breakpoint
REVOKE ALL ON public.catalog_dbt_test, public.dbt_test_result FROM PUBLIC, api_rw, jobs_rw;
--> statement-breakpoint
GRANT SELECT ON public.catalog_dbt_test, public.dbt_test_result TO api_rw;
--> statement-breakpoint
-- The catalog job replaces the definitions with the graph.
GRANT INSERT, DELETE ON public.catalog_dbt_test TO jobs_rw;
--> statement-breakpoint
-- The transform job records results and deletes the expired ones. recorded_at
-- is the database's, so a writer cannot age a result into retention.
GRANT INSERT (run_id, test_id, model_id, status, failures, message, execution_ms), SELECT (run_id, test_id, recorded_at), DELETE ON public.dbt_test_result TO jobs_rw;