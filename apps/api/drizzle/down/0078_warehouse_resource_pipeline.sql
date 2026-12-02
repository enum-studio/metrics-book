DROP FUNCTION public.warehouse_resource_pipeline_submissions(text,uuid);
--> statement-breakpoint
DROP FUNCTION public.warehouse_resource_pipeline_submission(text,uuid,text,text,text,text);
--> statement-breakpoint
DROP TABLE public.warehouse_resource_pipeline_receipt;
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
DROP FUNCTION public.warehouse_resource_pipeline_start(text,uuid);
DROP FUNCTION public.warehouse_resource_pipeline_observe(text,uuid,bigint,boolean);
DROP FUNCTION public.warehouse_resource_pipeline_pending(text);
DROP TABLE public.warehouse_resource_pipeline;
ALTER TABLE public.warehouse_resource_usage DROP CONSTRAINT warehouse_resource_usage_counts;
ALTER TABLE public.warehouse_resource_usage ADD CONSTRAINT warehouse_resource_usage_counts
  CHECK (overall >= 0 AND overall <= '9007199254740991'::bigint AND profiling >= 0 AND profiling <= overall);
