CREATE TABLE "warehouse_resource_pipeline" (
	"warehouse" text NOT NULL,
	"invocation_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"day" date NOT NULL,
	"observed_units" bigint NOT NULL,
	"stop_required" boolean NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "warehouse_resource_pipeline_pkey" PRIMARY KEY("warehouse","invocation_id"),
	CONSTRAINT "warehouse_resource_pipeline_engine" CHECK ("warehouse_resource_pipeline"."warehouse" in ('bigquery','snowflake')),
	CONSTRAINT "warehouse_resource_pipeline_units" CHECK ("warehouse_resource_pipeline"."observed_units" >= 0 and "warehouse_resource_pipeline"."observed_units" <= '9007199254740991'::bigint),
	CONSTRAINT "warehouse_resource_pipeline_finished" CHECK ("warehouse_resource_pipeline"."finished_at" is null or "warehouse_resource_pipeline"."finished_at" >= "warehouse_resource_pipeline"."started_at")
);
--> statement-breakpoint
ALTER TABLE "warehouse_resource_usage" DROP CONSTRAINT "warehouse_resource_usage_counts";
--> statement-breakpoint

CREATE UNIQUE INDEX "warehouse_resource_pipeline_pending_idx" ON "warehouse_resource_pipeline" USING btree ("warehouse") WHERE "warehouse_resource_pipeline"."finished_at" is null;
--> statement-breakpoint

CREATE INDEX "warehouse_resource_pipeline_day_idx" ON "warehouse_resource_pipeline" USING btree ("warehouse","day");
--> statement-breakpoint

ALTER TABLE "warehouse_resource_usage" ADD CONSTRAINT "warehouse_resource_usage_counts" CHECK ("warehouse_resource_usage"."overall" >= 0 and "warehouse_resource_usage"."profiling" >= 0 and "warehouse_resource_usage"."profiling" <= "warehouse_resource_usage"."overall");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.warehouse_resource_reserve(
  engine text, profile boolean, amount bigint, identity uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  policy public.warehouse_resource_policy;
  usage public.warehouse_resource_usage;
  existing public.warehouse_resource_reservation;
  observed date;
  overall_next bigint;
  profile_next bigint;
BEGIN
  IF engine IS NULL OR engine NOT IN ('bigquery','snowflake') OR profile IS NULL OR
    amount IS NULL OR amount < 0 OR amount > 9007199254740991 OR identity IS NULL THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('warehouse_resource_policy:' || engine, 0));
  IF EXISTS (
    SELECT FROM public.warehouse_resource_pipeline p
    WHERE p.warehouse=engine AND p.finished_at IS NULL
  ) THEN
    RETURN false;
  END IF;
  observed := (clock_timestamp() AT TIME ZONE 'UTC')::date;
  SELECT * INTO existing FROM public.warehouse_resource_reservation r
    WHERE r.warehouse=engine AND r.reservation_id=identity;
  SELECT * INTO policy FROM public.warehouse_resource_policy p WHERE p.warehouse=engine AND p.configured;
  IF NOT FOUND THEN
    RETURN NOT profile AND existing.warehouse IS NULL;
  END IF;
  IF policy.overall_daily_limit=0 OR (profile AND (
    policy.profile_daily_limit=0 OR (engine='bigquery' AND (
      policy.profile_max_bytes=0 OR amount>policy.profile_max_bytes
    ))
  )) THEN
    RETURN false;
  END IF;
  SELECT * INTO usage FROM public.warehouse_resource_usage u
    WHERE u.warehouse=engine AND u.day=observed;
  IF existing.warehouse IS NOT NULL THEN
    RETURN existing.day=observed AND existing.profiling=profile AND existing.units=amount
      AND coalesce(usage.overall,0)<=policy.overall_daily_limit
      AND (NOT profile OR coalesce(usage.profiling,0)<=policy.profile_daily_limit);
  END IF;
  overall_next := coalesce(usage.overall,0)+amount;
  profile_next := coalesce(usage.profiling,0)+CASE WHEN profile THEN amount ELSE 0 END;
  IF overall_next>policy.overall_daily_limit OR (profile AND profile_next>policy.profile_daily_limit) THEN
    RETURN false;
  END IF;
  IF usage.warehouse IS NULL THEN
    -- Provider requests cannot be retried across days. Keep a wider history
    -- for inspection and purge keys once a later day's first job is accepted.
    DELETE FROM public.warehouse_resource_reservation r
      WHERE r.warehouse=engine AND r.day<observed-30;
  END IF;
  INSERT INTO public.warehouse_resource_reservation
    (warehouse,reservation_id,day,profiling,units) VALUES(engine,identity,observed,profile,amount);
  INSERT INTO public.warehouse_resource_usage
    (warehouse,day,overall,profiling,overall_warned,profiling_warned)
    VALUES(engine,observed,overall_next,profile_next,
      coalesce(usage.overall_warned,false) OR overall_next::numeric*100>=policy.overall_daily_limit::numeric*policy.soft_percent,
      coalesce(usage.profiling_warned,false) OR (policy.profile_daily_limit>0 AND
        profile_next::numeric*100>=policy.profile_daily_limit::numeric*policy.soft_percent))
    ON CONFLICT (warehouse,day) DO UPDATE SET
      overall=excluded.overall,profiling=excluded.profiling,
      overall_warned=excluded.overall_warned,profiling_warned=excluded.profiling_warned;
  RETURN true;
END;
$$;

--> statement-breakpoint
REVOKE ALL ON public.warehouse_resource_pipeline FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT SELECT,MAINTAIN ON public.warehouse_resource_pipeline TO backup_reader;
--> statement-breakpoint
CREATE FUNCTION public.warehouse_resource_pipeline_pending(engine text)
RETURNS TABLE(invocation_id uuid, started_at timestamptz, observed_units bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT p.invocation_id,p.started_at,p.observed_units
  FROM public.warehouse_resource_pipeline p
  WHERE p.warehouse=engine AND p.finished_at IS NULL;
$$;
REVOKE ALL ON FUNCTION public.warehouse_resource_pipeline_pending(text)
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT EXECUTE ON FUNCTION public.warehouse_resource_pipeline_pending(text) TO jobs_rw;
--> statement-breakpoint
CREATE FUNCTION public.warehouse_resource_pipeline_start(engine text, run_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  begins timestamptz;
  accounting_day date;
  hard_limit bigint;
  used bigint;
BEGIN
  IF engine IS NULL OR engine NOT IN ('bigquery','snowflake') OR run_id IS NULL THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('warehouse_resource_policy:' || engine,0));
  IF EXISTS (
    SELECT FROM public.warehouse_resource_pipeline p
    WHERE p.warehouse=engine AND (p.finished_at IS NULL OR p.invocation_id=run_id)
  ) THEN
    RETURN false;
  END IF;
  SELECT p.overall_daily_limit INTO hard_limit FROM public.warehouse_resource_policy p
    WHERE p.warehouse=engine AND p.configured;
  IF NOT FOUND THEN
    RETURN true;
  END IF;
  begins := clock_timestamp();
  accounting_day := (begins AT TIME ZONE 'UTC')::date;
  SELECT u.overall INTO used FROM public.warehouse_resource_usage u WHERE u.warehouse=engine AND u.day=accounting_day;
  IF coalesce(used,0)>=hard_limit THEN
    RETURN false;
  END IF;
  DELETE FROM public.warehouse_resource_pipeline p
    WHERE p.warehouse=engine AND p.day<accounting_day-30 AND p.finished_at IS NOT NULL;
  INSERT INTO public.warehouse_resource_pipeline
    (warehouse,invocation_id,started_at,day,observed_units,stop_required)
    VALUES(engine,run_id,begins,accounting_day,0,false);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.warehouse_resource_pipeline_start(text,uuid)
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT EXECUTE ON FUNCTION public.warehouse_resource_pipeline_start(text,uuid) TO jobs_rw;
--> statement-breakpoint
CREATE FUNCTION public.warehouse_resource_pipeline_observe(
  engine text, run_id uuid, total_units bigint, finished boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  workspace public.warehouse_resource_policy;
  measured public.warehouse_resource_pipeline;
  usage public.warehouse_resource_usage;
  seen_at timestamptz;
  to_charge bigint;
  next_overall bigint;
  stop_now boolean;
BEGIN
  IF engine IS NULL OR engine NOT IN ('bigquery','snowflake') OR run_id IS NULL OR
    total_units IS NULL OR total_units<0 OR total_units>9007199254740991 OR finished IS NULL THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('warehouse_resource_policy:' || engine,0));
  SELECT * INTO measured FROM public.warehouse_resource_pipeline p
    WHERE p.warehouse=engine AND p.invocation_id=run_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF measured.finished_at IS NOT NULL THEN
    RETURN finished AND total_units=measured.observed_units AND NOT measured.stop_required;
  END IF;
  IF total_units<measured.observed_units THEN
    -- A stale provider observation must never reduce the durable total or
    -- attest completion. Keep holding the invocation pending recovery.
    UPDATE public.warehouse_resource_pipeline SET stop_required=true
      WHERE warehouse=engine AND invocation_id=run_id;
    RETURN false;
  END IF;
  seen_at := clock_timestamp();
  SELECT * INTO workspace FROM public.warehouse_resource_policy p
    WHERE p.warehouse=engine AND p.configured;
  SELECT * INTO usage FROM public.warehouse_resource_usage u
    WHERE u.warehouse=engine AND u.day=measured.day;
  to_charge := total_units-measured.observed_units;
  next_overall := coalesce(usage.overall,0)+to_charge;
  stop_now := measured.stop_required OR measured.day<>(seen_at AT TIME ZONE 'UTC')::date OR
    workspace.warehouse IS NULL OR next_overall>=workspace.overall_daily_limit;
  IF to_charge>0 THEN
    -- Account observed spend even if the provider had already exceeded its
    -- allowance before the meter could enforce cancellation.
    INSERT INTO public.warehouse_resource_usage
      (warehouse,day,overall,profiling,overall_warned,profiling_warned)
      VALUES(engine,measured.day,next_overall,0,coalesce(
        workspace.overall_daily_limit>0 AND next_overall::numeric*100>=workspace.overall_daily_limit::numeric*workspace.soft_percent,
        false),false)
      ON CONFLICT (warehouse,day) DO UPDATE SET
        overall=excluded.overall,
        overall_warned=warehouse_resource_usage.overall_warned OR excluded.overall_warned;
  END IF;
  UPDATE public.warehouse_resource_pipeline SET
    observed_units=total_units,stop_required=stop_now,finished_at=CASE WHEN finished THEN seen_at END
    WHERE warehouse=engine AND invocation_id=run_id;
  RETURN NOT stop_now;
END;
$$;
REVOKE ALL ON FUNCTION public.warehouse_resource_pipeline_observe(text,uuid,bigint,boolean)
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT EXECUTE ON FUNCTION public.warehouse_resource_pipeline_observe(text,uuid,bigint,boolean) TO jobs_rw;
--> statement-breakpoint
CREATE TABLE "warehouse_resource_pipeline_receipt" (
	"warehouse" text NOT NULL,
	"invocation_id" uuid NOT NULL,
	"submission_id" text NOT NULL,
	"project" text NOT NULL,
	"location" text NOT NULL,
	"query_id" text,
	CONSTRAINT "warehouse_resource_pipeline_receipt_pkey" PRIMARY KEY("warehouse","invocation_id","submission_id")
);
--> statement-breakpoint
ALTER TABLE "warehouse_resource_pipeline_receipt" ADD CONSTRAINT "warehouse_resource_pipeline_receipt_invocation_fk" FOREIGN KEY ("warehouse","invocation_id") REFERENCES "public"."warehouse_resource_pipeline"("warehouse","invocation_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON public.warehouse_resource_pipeline_receipt FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT SELECT,MAINTAIN ON public.warehouse_resource_pipeline_receipt TO backup_reader;
--> statement-breakpoint
CREATE FUNCTION public.warehouse_resource_pipeline_submission(
    engine text, invocation uuid, submission text, provider_project text, provider_location text, exact_query text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  pipeline public.warehouse_resource_pipeline;
  receipt public.warehouse_resource_pipeline_receipt;
BEGIN
  IF invocation IS NULL OR submission IS NULL OR provider_project IS NULL OR provider_location IS NULL OR engine IS NULL THEN
    RETURN false;
  END IF;
  IF engine='bigquery' THEN
    IF submission !~ '^[A-Za-z0-9_-]{1,128}$' OR provider_project !~ '^[A-Za-z0-9_.:-]{1,128}$'
      OR provider_location !~ '^[A-Za-z0-9_-]{1,63}$' OR exact_query IS NOT NULL THEN
      RETURN false;
    END IF;
  ELSIF engine='snowflake' THEN
    IF submission !~ '^[a-f0-9]{32}$' OR provider_project<>'' OR provider_location<>''
      OR (exact_query IS NOT NULL AND exact_query !~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') THEN
      RETURN false;
    END IF;
  ELSE
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('warehouse_resource_policy:' || engine,0));
  SELECT p.* INTO pipeline FROM public.warehouse_resource_pipeline p
    WHERE p.warehouse=engine AND p.invocation_id=invocation AND p.finished_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  SELECT r.* INTO receipt FROM public.warehouse_resource_pipeline_receipt r
    WHERE r.warehouse=engine AND r.invocation_id=invocation AND r.submission_id=submission;
  IF exact_query IS NOT NULL THEN
    IF receipt.submission_id IS NULL OR (receipt.query_id IS NOT NULL AND receipt.query_id<>exact_query) THEN
      RETURN false;
    END IF;
    UPDATE public.warehouse_resource_pipeline_receipt r SET query_id=exact_query
      WHERE r.warehouse=engine AND r.invocation_id=invocation AND r.submission_id=submission;
    RETURN true;
  END IF;
  IF pipeline.stop_required
    OR pipeline.day<>(clock_timestamp() AT TIME ZONE 'UTC')::date OR NOT EXISTS (
      SELECT FROM public.warehouse_resource_policy p
      LEFT JOIN public.warehouse_resource_usage u ON u.warehouse=p.warehouse AND u.day=pipeline.day
      WHERE p.warehouse=engine AND p.configured AND p.overall_daily_limit>coalesce(u.overall,0)
    ) THEN
    RETURN false;
  END IF;
  IF receipt.submission_id IS NOT NULL THEN
    -- BigQuery jobs.insert is idempotent for this exact project/location/id.
    RETURN engine='bigquery' AND receipt.project=provider_project
      AND lower(receipt.location)=lower(provider_location);
  END IF;
  IF (SELECT count(*) FROM public.warehouse_resource_pipeline_receipt r
      WHERE r.warehouse=engine AND r.invocation_id=invocation)>=1024 THEN
    RETURN false;
  END IF;
  INSERT INTO public.warehouse_resource_pipeline_receipt
    (warehouse,invocation_id,submission_id,project,location)
    VALUES(engine,invocation,submission,provider_project,provider_location);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.warehouse_resource_pipeline_submission(text,uuid,text,text,text,text)
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT EXECUTE ON FUNCTION public.warehouse_resource_pipeline_submission(text,uuid,text,text,text,text) TO jobs_rw;
--> statement-breakpoint
CREATE FUNCTION public.warehouse_resource_pipeline_submissions(engine text, invocation uuid)
RETURNS TABLE(submission_id text,project text,location text,query_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT r.submission_id,r.project,r.location,r.query_id FROM public.warehouse_resource_pipeline_receipt r
  JOIN public.warehouse_resource_pipeline p USING (warehouse,invocation_id)
  WHERE r.warehouse=engine AND r.invocation_id=invocation AND p.finished_at IS NULL
  ORDER BY r.submission_id;
$$;
REVOKE ALL ON FUNCTION public.warehouse_resource_pipeline_submissions(text,uuid)
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT EXECUTE ON FUNCTION public.warehouse_resource_pipeline_submissions(text,uuid) TO jobs_rw;
