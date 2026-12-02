CREATE TABLE "job_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"taken_at" timestamp with time zone,
	"run_id" uuid
);
--> statement-breakpoint
CREATE TABLE "run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job" text NOT NULL,
	"trigger" text NOT NULL,
	"git_sha" text NOT NULL,
	"scale" numeric,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text NOT NULL,
	"error" text,
	CONSTRAINT "run_trigger_check" CHECK ("run"."trigger" in ('schedule', 'manual', 'deploy', 'bench')),
	CONSTRAINT "run_status_check" CHECK ("run"."status" in ('running', 'passed', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "run_step" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"wall_ms" integer NOT NULL,
	"cpu_ms" integer,
	"peak_rss_bytes" bigint,
	"rows" bigint,
	"bytes" bigint,
	"status" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"log_tail" text,
	CONSTRAINT "run_step_kind_check" CHECK ("run_step"."kind" in ('dlt_pipeline', 'dlt_resource', 'dbt_model', 'publish', 'prepare_serving', 'lineage', 'embed')),
	CONSTRAINT "run_step_status_check" CHECK ("run_step"."status" in ('passed', 'failed', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_step" ADD CONSTRAINT "run_step_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

-- The grants, added by hand below what drizzle-kit wrote. One role per
-- container (spec, Security): the migrator owns every table, and each other
-- role gets only what its container does. A table added later gets its grants
-- in the migration that adds it, as these do.

-- The runner records runs and steps, and takes job requests.
grant select, insert, update on run, run_step, job_request to jobs_rw;--> statement-breakpoint
grant usage on sequence run_step_id_seq to jobs_rw;--> statement-breakpoint
-- The api reads the run records and asks for a job; it never writes a run.
grant select on run, run_step to api_rw;--> statement-breakpoint
grant select, insert on job_request to api_rw;
