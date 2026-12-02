CREATE TABLE "report_preview" (
	"report_path" text NOT NULL,
	"role" text NOT NULL,
	"theme" text NOT NULL,
	"png" "bytea" NOT NULL,
	"sha256" text NOT NULL,
	"rendered_at" timestamp with time zone NOT NULL,
	"run_id" uuid NOT NULL,
	CONSTRAINT "report_preview_report_path_role_theme_pk" PRIMARY KEY("report_path","role","theme"),
	CONSTRAINT "report_preview_theme_check" CHECK ("report_preview"."theme" in ('light', 'dark')),
	CONSTRAINT "report_preview_size_check" CHECK (octet_length("report_preview"."png") <= 5242880)
);
--> statement-breakpoint
ALTER TABLE "run_step" DROP CONSTRAINT "run_step_kind_check";--> statement-breakpoint
ALTER TABLE "report_preview" ADD CONSTRAINT "report_preview_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_step" ADD CONSTRAINT "run_step_kind_check" CHECK ("run_step"."kind" in ('dlt_pipeline', 'dlt_resource', 'dbt_build', 'dbt_model', 'publish', 'rollback', 'prepare_serving', 'lineage', 'embed', 'expire_results', 'ops', 'prune', 'backup', 'restore', 'preview'));
--> statement-breakpoint
REVOKE ALL ON report_preview FROM PUBLIC, api_rw, jobs_rw;
GRANT SELECT ON report_preview TO api_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON report_preview TO jobs_rw;

--> statement-breakpoint
ALTER TABLE "report_preview" ADD CONSTRAINT "report_preview_path_check" CHECK ("report_preview"."report_path" like '%.html' and strpos("report_preview"."report_path", '..') = 0 and "report_preview"."report_path" !~ '[\\\x01-\x1f\x7f-\u009f]' and "report_preview"."report_path" !~ '(^|/)[.]?(/|$)');
ALTER TABLE "report_preview" ADD CONSTRAINT "report_preview_role_check" CHECK ("report_preview"."role" ~ '^[a-z][a-z0-9_]*$');
ALTER TABLE "report_preview" ADD CONSTRAINT "report_preview_sha256_check" CHECK ("report_preview"."sha256" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "report_preview" ADD CONSTRAINT "report_preview_signature_check" CHECK (substring("report_preview"."png" from 1 for 8) = decode('89504e470d0a1a0a', 'hex'));--> statement-breakpoint
ALTER TABLE "report_preview" ADD CONSTRAINT "report_preview_rendered_at_check" CHECK (isfinite("report_preview"."rendered_at") and "report_preview"."rendered_at" >= timestamptz '0001-01-01 00:00:00+00' and "report_preview"."rendered_at" <= now() + interval '1 hour');
