CREATE TABLE "query_execution" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"sql" text NOT NULL,
	"git_sha" text NOT NULL,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "query_execution_git_sha_check" CHECK ("query_execution"."git_sha" ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
	CONSTRAINT "query_execution_sql_bytes_check" CHECK (octet_length("query_execution"."sql") <= 262144)
);
--> statement-breakpoint
ALTER TABLE "run_step" DROP CONSTRAINT "run_step_kind_check";--> statement-breakpoint
ALTER TABLE "embedding_usage" ADD COLUMN "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "embedding_usage" ADD COLUMN "run_id" uuid;--> statement-breakpoint
ALTER TABLE "embedding_usage" ADD COLUMN "request_id" uuid;--> statement-breakpoint
ALTER TABLE "embedding_usage" ADD CONSTRAINT "embedding_usage_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_event_security_totals_idx" ON "audit_event" USING btree ("request_id","decision","action") WHERE not ("audit_event"."resource_kind"='ops' and "audit_event"."resource_id"='metrics' and "audit_event"."action"='read')
      and (("audit_event"."decision"='deny' and ("audit_event"."status"='forbidden' or "audit_event"."reason"='policy')) or
        ("audit_event"."decision"='allow' and "audit_event"."status"='ok' and "audit_event"."resource_kind"='admin' and "audit_event"."action" in
          ('add_service_account_key','create_service_account_api_key','revoke_service_account_key','revoke_service_account_api_key','revoke_connection')));--> statement-breakpoint
CREATE INDEX "audit_event_action_status_dataset_at_idx" ON "audit_event" USING btree ("action","status","dataset","at");--> statement-breakpoint
CREATE INDEX "embedding_usage_at_idx" ON "embedding_usage" USING btree ("at");--> statement-breakpoint
ALTER TABLE "embedding_usage" ADD CONSTRAINT "embedding_usage_duration_ms_check" CHECK ("embedding_usage"."duration_ms" >= 0);--> statement-breakpoint
ALTER TABLE "embedding_usage" ADD CONSTRAINT "embedding_usage_cause_check" CHECK (("embedding_usage"."run_id" is null and "embedding_usage"."request_id" is null) or ("embedding_usage"."purpose" = 'document' and "embedding_usage"."run_id" is not null and "embedding_usage"."request_id" is null) or ("embedding_usage"."purpose" = 'query' and "embedding_usage"."run_id" is null and "embedding_usage"."request_id" is not null));--> statement-breakpoint
ALTER TABLE "job_request" ADD COLUMN "completed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "job_request" ADD COLUMN "legacy_closed" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- One database predicate governs admission and the upgrade of older queue bodies.
CREATE FUNCTION public.ops_job_args_valid("job" text,"args" jsonb,"trigger" text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
SELECT coalesce(case when "job" in ('ops_explain','ops_disk','bench','rollback','restore_test','backup') and jsonb_typeof("args") <> 'object' then false else case "job"
        when 'ops_explain' then "trigger" = 'manual' and jsonb_typeof("args") = 'object'
          and char_length("args"->>'target') <= 256 and (
            ("args"->>'target' ~ '^query:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              and "args" ?& array['target','dataset']
              and "args" - array['target','dataset'] = '{}'::jsonb
              and jsonb_typeof("args"->'dataset') = 'string'
              and "args"->>'dataset' ~ '^(?!\.+$)[A-Za-z0-9_.-]{1,128}$')
            or ("args"->>'target' ~ '^model:model\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*(\.v[0-9]+)?$'
              and "args" ? 'target' and "args" - 'target' = '{}'::jsonb))
        when 'ops_disk' then "trigger" = 'manual' and "args" = '{}'::jsonb
        when 'rollback' then "trigger" = 'manual' and "args" = '{}'::jsonb
        when 'bench' then "trigger" = 'bench' and "args" ? 'scale'
          and "args" - 'scale' = '{}'::jsonb
          and case when jsonb_typeof("args"->'scale') = 'number'
            then ("args"->>'scale')::numeric > 0 and ("args"->>'scale')::numeric <= 10 else false end
        when 'backup' then "trigger" in ('manual','schedule') and "args" = '{}'::jsonb
        when 'restore_test' then "trigger" in ('manual','schedule') and (
          ("trigger" = 'schedule' and "args" = '{}'::jsonb) or (
            "args" ? 'backup_id' and "args" - 'backup_id' = '{}'::jsonb
            and jsonb_typeof("args"->'backup_id') = 'string'
            and char_length("args"->>'backup_id') <= 80
            and "args"->>'backup_id' ~ '^(latest|([0-9]{4}((0[13578]|1[02])(0[1-9]|[12][0-9]|3[01])|(0[469]|11)(0[1-9]|[12][0-9]|30)|02(0[1-9]|1[0-9]|2[0-8]))|([0-9]{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)0229)T([01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'))
        else true end end, false);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.ops_job_args_valid(text,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ops_job_args_valid(text,jsonb,text) TO api_rw,jobs_rw;
--> statement-breakpoint
-- Old bench runs have no Phase 7 scale; retain them as closed, unmeasured evidence.
UPDATE run SET status='skipped',finished_at=coalesce(finished_at,clock_timestamp()),
  error='Closed incompatible pre-Phase 7 operational history.'
WHERE NOT coalesce((job='bench')=(trigger='bench') AND (trigger='bench')=(scale IS NOT NULL),false)
  OR (scale IS NOT NULL AND NOT (scale>0 AND scale<=10));
--> statement-breakpoint
UPDATE job_request SET taken_at=run.started_at
  FROM run WHERE job_request.run_id=run.id AND job_request.taken_at IS NULL;
--> statement-breakpoint
UPDATE job_request SET completed_at=coalesce(run.finished_at,clock_timestamp())
  FROM run WHERE job_request.run_id=run.id AND run.status IN ('passed','failed','skipped');
--> statement-breakpoint
-- Terminal evidence keeps its original run, even when its old request body is incompatible.
UPDATE job_request SET legacy_closed=true FROM run
  WHERE job_request.run_id=run.id AND job_request.completed_at IS NOT NULL
    AND (NOT public.ops_job_args_valid(job_request.job,job_request.args,job_request.trigger) OR job_request.job<>run.job);
--> statement-breakpoint
-- Retire incompatible requests and duplicate pending slots without allowing a taker to reopen them.
WITH ranked AS (
  SELECT request.id,row_number() OVER(PARTITION BY request.job
    ORDER BY (run.status='running') DESC NULLS LAST,request.requested_at DESC,request.id DESC) AS position
  FROM job_request request LEFT JOIN run ON run.id=request.run_id
  WHERE request.completed_at IS NULL AND public.ops_job_args_valid(request.job,request.args,request.trigger)
    AND (request.taken_at IS NULL OR request.run_id IS NOT NULL)
    AND (request.run_id IS NULL OR run.job=request.job)
), closing AS MATERIALIZED (
  SELECT request.id,request.job,request.trigger,request.run_id AS previous_run_id,gen_random_uuid() AS closed_run_id
  FROM job_request request LEFT JOIN ranked ON ranked.id=request.id LEFT JOIN run ON run.id=request.run_id
  WHERE request.completed_at IS NULL AND (NOT public.ops_job_args_valid(request.job,request.args,request.trigger)
    OR (request.taken_at IS NOT NULL AND request.run_id IS NULL)
    OR (request.run_id IS NOT NULL AND run.job<>request.job)
    OR (request.job IN ('rollback','bench','restore_test') AND request.completed_at IS NULL AND ranked.position>1))
), stopped AS (
  UPDATE run SET status='skipped',finished_at=coalesce(finished_at,clock_timestamp()),
    error='Closed duplicate pre-Phase 7 operational request.'
  FROM closing WHERE run.id=closing.previous_run_id AND run.status='running' RETURNING run.id
), recorded AS (
  INSERT INTO run(id,job,trigger,git_sha,status,finished_at,error)
  SELECT closed_run_id,job,trigger,'phase-7-migration','skipped',clock_timestamp(),
    'Closed incompatible or duplicate pre-Phase 7 operational request.' FROM closing RETURNING id
)
UPDATE job_request SET run_id=closing.closed_run_id,taken_at=coalesce(taken_at,clock_timestamp()),completed_at=clock_timestamp(),legacy_closed=true
FROM closing JOIN recorded ON recorded.id=closing.closed_run_id WHERE job_request.id=closing.id;
--> statement-breakpoint
-- Closing a duplicate can finish a run shared by a retained request.
UPDATE job_request SET completed_at=coalesce(run.finished_at,clock_timestamp())
  FROM run WHERE job_request.run_id=run.id AND run.status IN ('passed','failed','skipped');
--> statement-breakpoint
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_ops_args_check" CHECK (("job_request"."legacy_closed" and "job_request"."completed_at" is not null) or public.ops_job_args_valid("job_request"."job","job_request"."args","job_request"."trigger"));--> statement-breakpoint
ALTER TABLE "run" ADD CONSTRAINT "run_scale_check" CHECK ("run"."status" = 'skipped' or ("run"."scale" > 0 and "run"."scale" <= 10));--> statement-breakpoint
ALTER TABLE "run" ADD CONSTRAINT "run_bench_check" CHECK ("run"."status" = 'skipped' or (("run"."job" = 'bench') = ("run"."trigger" = 'bench') and ("run"."trigger" = 'bench') = ("run"."scale" is not null)));--> statement-breakpoint
ALTER TABLE "run_step" ADD CONSTRAINT "run_step_kind_check" CHECK ("run_step"."kind" in ('dlt_pipeline', 'dlt_resource', 'dbt_build', 'dbt_model', 'publish', 'rollback', 'prepare_serving', 'lineage', 'embed', 'expire_results', 'ops', 'prune', 'backup', 'restore'));
--> statement-breakpoint
CREATE UNIQUE INDEX "job_request_pending_rollback_uidx" ON "job_request" USING btree ("job") WHERE "job_request"."job" = 'rollback' and "job_request"."completed_at" is null;
--> statement-breakpoint
CREATE UNIQUE INDEX "job_request_pending_maintenance_uidx" ON "job_request" USING btree ("job") WHERE "job_request"."job" in ('bench','restore_test') and "job_request"."completed_at" is null;
--> statement-breakpoint
-- Compiled SQL and its clock are immutable to the API; only retention deletes it.
GRANT SELECT ON query_execution TO api_rw;
GRANT INSERT (request_id, sql, git_sha) ON query_execution TO api_rw;
GRANT SELECT, DELETE ON query_execution TO jobs_rw;
--> statement-breakpoint
GRANT INSERT (duration_ms, request_id) ON embedding_usage TO api_rw;
GRANT INSERT (duration_ms, run_id) ON embedding_usage TO jobs_rw;

-- Down: use a separately reviewed reverse migration, never a startup downgrade.
-- Refuse reversal while query_execution has rows, embedding_usage has new evidence,
-- ops job requests exist, run.scale is present, or steps use the new kinds.
-- Only after that refusal check may it restore the old checks/grants and drop additions.

--> statement-breakpoint
-- Completion follows the actual run, never a queue writer's assertion.
CREATE FUNCTION job_request_completion() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.job='catalog' THEN
    PERFORM pg_advisory_xact_lock(hashtext('metrics_book.catalog_enqueue'));
  END IF;
  NEW.completed_at := NULL;
  IF NEW.run_id IS NOT NULL THEN
    SELECT CASE WHEN status IN ('passed','failed','skipped') THEN coalesce(finished_at,clock_timestamp()) END
      INTO NEW.completed_at FROM public.run WHERE id=NEW.run_id FOR SHARE;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION job_request_completion() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER job_request_completion BEFORE INSERT OR UPDATE ON job_request
  FOR EACH ROW EXECUTE FUNCTION job_request_completion();
--> statement-breakpoint
CREATE FUNCTION job_request_run_completion() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.job_request SET completed_at = CASE WHEN NEW.status IN ('passed','failed','skipped')
    THEN coalesce(NEW.finished_at,clock_timestamp()) END WHERE run_id=NEW.id;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION job_request_run_completion() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER job_request_run_completion AFTER UPDATE OF status,finished_at ON run
  FOR EACH ROW EXECUTE FUNCTION job_request_run_completion();
--> statement-breakpoint
REVOKE UPDATE ON job_request FROM jobs_rw;
GRANT UPDATE (taken_at,run_id) ON job_request TO jobs_rw;

--> statement-breakpoint
REVOKE INSERT ON job_request FROM api_rw;
GRANT INSERT (id,job,args,trigger,requested_by) ON job_request TO api_rw;
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_taken_run_check" CHECK ("job_request"."taken_at" is null or "job_request"."run_id" is not null);
--> statement-breakpoint
ALTER TABLE "query_rate" ADD COLUMN "bucket" text DEFAULT 'query' NOT NULL;
ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_principal_kind_principal_id_window_start_pk";
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_principal_kind_principal_id_window_start_pk" PRIMARY KEY("bucket","principal_kind","principal_id","window_start");
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request'));

--> statement-breakpoint
REVOKE INSERT ON job_request FROM jobs_rw;
GRANT INSERT(id,job,args,trigger,requested_by,requested_at,taken_at,run_id) ON job_request TO jobs_rw;

--> statement-breakpoint
-- Provider subjects survive recovery; reusable provider tokens never do.
UPDATE "account" SET "access_token" = NULL, "refresh_token" = NULL, "id_token" = NULL, "password" = NULL;
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_no_provider_tokens_check" CHECK ("account"."access_token" is null and "account"."refresh_token" is null and "account"."id_token" is null and "account"."password" is null);
