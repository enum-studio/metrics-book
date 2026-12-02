CREATE TABLE "warehouse_resource_policy" (
	"warehouse" text PRIMARY KEY NOT NULL,
	"configured" boolean NOT NULL,
	"revision" bigint NOT NULL,
	"profile_memory_mib" integer NOT NULL,
	"profile_timeout_seconds" integer NOT NULL,
	"profile_threads" integer NOT NULL,
	"profile_max_bytes" bigint NOT NULL,
	"overall_daily_limit" bigint NOT NULL,
	"profile_daily_limit" bigint NOT NULL,
	"soft_percent" integer NOT NULL,
	CONSTRAINT "warehouse_resource_policy_revision" CHECK ("warehouse_resource_policy"."revision" > 0),
	CONSTRAINT "warehouse_resource_policy_engine" CHECK ("warehouse_resource_policy"."warehouse" in ('duckdb','bigquery','snowflake')),
	CONSTRAINT "warehouse_resource_policy_local" CHECK (("warehouse_resource_policy"."profile_memory_mib" >= 16 and "warehouse_resource_policy"."profile_memory_mib" <= 512) and ("warehouse_resource_policy"."profile_timeout_seconds" >= 1 and "warehouse_resource_policy"."profile_timeout_seconds" <= case when "warehouse_resource_policy"."warehouse" = 'duckdb' then 30 else 300 end) and ("warehouse_resource_policy"."profile_threads" >= 1 and "warehouse_resource_policy"."profile_threads" <= 4)),
	CONSTRAINT "warehouse_resource_policy_daily" CHECK ("warehouse_resource_policy"."overall_daily_limit" >= 0 and "warehouse_resource_policy"."overall_daily_limit" <= '9007199254740991'::bigint and "warehouse_resource_policy"."profile_daily_limit" >= 0 and "warehouse_resource_policy"."profile_daily_limit" <= "warehouse_resource_policy"."overall_daily_limit" and "warehouse_resource_policy"."profile_max_bytes" >= 0 and "warehouse_resource_policy"."profile_max_bytes" <= '9007199254740991'::bigint),
	CONSTRAINT "warehouse_resource_policy_soft" CHECK ("warehouse_resource_policy"."soft_percent" >= 1 and "warehouse_resource_policy"."soft_percent" <= 100)
);
--> statement-breakpoint
CREATE TABLE "warehouse_resource_reservation" (
	"warehouse" text NOT NULL,
	"reservation_id" uuid NOT NULL,
	"day" date NOT NULL,
	"profiling" boolean NOT NULL,
	"units" bigint NOT NULL,
	CONSTRAINT "warehouse_resource_reservation_pkey" PRIMARY KEY("warehouse","reservation_id"),
	CONSTRAINT "warehouse_resource_reservation_engine" CHECK ("warehouse_resource_reservation"."warehouse" in ('bigquery','snowflake')),
	CONSTRAINT "warehouse_resource_reservation_units" CHECK ("warehouse_resource_reservation"."units" >= 0 and "warehouse_resource_reservation"."units" <= '9007199254740991'::bigint)
);
--> statement-breakpoint
CREATE TABLE "warehouse_resource_usage" (
	"warehouse" text NOT NULL,
	"day" date NOT NULL,
	"overall" bigint NOT NULL,
	"profiling" bigint NOT NULL,
	"overall_warned" boolean NOT NULL,
	"profiling_warned" boolean NOT NULL,
	CONSTRAINT "warehouse_resource_usage_pkey" PRIMARY KEY("warehouse","day"),
	CONSTRAINT "warehouse_resource_usage_engine" CHECK ("warehouse_resource_usage"."warehouse" in ('bigquery','snowflake')),
	CONSTRAINT "warehouse_resource_usage_counts" CHECK ("warehouse_resource_usage"."overall" >= 0 and "warehouse_resource_usage"."overall" <= '9007199254740991'::bigint and "warehouse_resource_usage"."profiling" >= 0 and "warehouse_resource_usage"."profiling" <= "warehouse_resource_usage"."overall")
);

--> statement-breakpoint
CREATE INDEX "warehouse_resource_reservation_day_idx" ON "warehouse_resource_reservation" USING btree ("warehouse","day");
--> statement-breakpoint
REVOKE ALL ON public.warehouse_resource_policy,public.warehouse_resource_usage,public.warehouse_resource_reservation
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT SELECT ON public.warehouse_resource_policy TO api_rw,jobs_rw;
GRANT SELECT,INSERT,UPDATE ON public.warehouse_resource_policy TO access_owner;
GRANT SELECT ON public.warehouse_resource_usage TO access_owner;
GRANT UPDATE(overall_warned,profiling_warned) ON public.warehouse_resource_usage TO access_owner;
GRANT SELECT ON public.warehouse_resource_usage TO api_rw;
GRANT SELECT,MAINTAIN ON public.warehouse_resource_policy,public.warehouse_resource_usage,
  public.warehouse_resource_reservation TO backup_reader;
--> statement-breakpoint
CREATE FUNCTION public.warehouse_resource_reserve(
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
REVOKE ALL ON FUNCTION public.warehouse_resource_reserve(text,boolean,bigint,uuid)
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT EXECUTE ON FUNCTION public.warehouse_resource_reserve(text,boolean,bigint,uuid)
  TO jobs_rw;
--> statement-breakpoint
CREATE FUNCTION public.warehouse_resource_apply(
  person_id text,session_id text,channel text,client text,request uuid,engine text,expected bigint,policy jsonb
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior jsonb; saved jsonb; observed bigint;
BEGIN
  PERFORM public.lock_access_state();
  IF channel IS NULL OR channel NOT IN ('web','cli') OR NOT EXISTS(
    SELECT FROM public.session s JOIN public."user" u ON u.id=s.user_id
    WHERE s.id=session_id AND u.id=person_id AND s.expires_at>clock_timestamp() AND NOT u.banned
    FOR SHARE OF s,u
  ) OR EXISTS(SELECT FROM public.access_impersonation WHERE target_session_id=session_id)
    OR NOT coalesce(public.access_person(person_id)->'roles' ? 'admin',false) THEN
    RAISE EXCEPTION 'Live original admin session required'
      USING errcode='42501',constraint='warehouse_resource_person_check';
  END IF;
  IF engine IS NULL OR engine NOT IN ('duckdb','bigquery','snowflake') THEN
    RAISE invalid_parameter_value;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('warehouse_resource_policy:' || engine,0));
  SELECT p.revision,CASE WHEN p.configured THEN to_jsonb(p)-array['warehouse','configured','revision'] END
    INTO observed,prior FROM public.warehouse_resource_policy p WHERE p.warehouse=engine;
  IF expected IS DISTINCT FROM coalesce(observed,0) THEN
    RAISE EXCEPTION 'Warehouse resource policy changed'
      USING errcode='40001',constraint='warehouse_resource_revision_check';
  END IF;
  IF policy IS NULL THEN
    UPDATE public.warehouse_resource_policy p SET configured=false,revision=p.revision+1 WHERE p.warehouse=engine;
  ELSE
    INSERT INTO public.warehouse_resource_policy
      (warehouse,configured,revision,profile_memory_mib,profile_timeout_seconds,profile_threads,profile_max_bytes,
        overall_daily_limit,profile_daily_limit,soft_percent)
    SELECT engine,true,expected+1,input.profile_memory_mib,input.profile_timeout_seconds,input.profile_threads,
      input.profile_max_bytes,input.overall_daily_limit,input.profile_daily_limit,input.soft_percent
    FROM jsonb_populate_record(NULL::public.warehouse_resource_policy,policy) input
    ON CONFLICT (warehouse) DO UPDATE SET
      configured=true,revision=excluded.revision,profile_memory_mib=excluded.profile_memory_mib,
      profile_timeout_seconds=excluded.profile_timeout_seconds,profile_threads=excluded.profile_threads,
      profile_max_bytes=excluded.profile_max_bytes,overall_daily_limit=excluded.overall_daily_limit,
      profile_daily_limit=excluded.profile_daily_limit,soft_percent=excluded.soft_percent;
    SELECT to_jsonb(p)-array['warehouse','configured','revision'] INTO saved FROM public.warehouse_resource_policy p WHERE p.warehouse=engine;
    UPDATE public.warehouse_resource_usage u SET
      overall_warned=u.overall_warned OR (p.overall_daily_limit>0 AND
        u.overall::numeric*100>=p.overall_daily_limit::numeric*p.soft_percent),
      profiling_warned=u.profiling_warned OR (p.profile_daily_limit>0 AND
        u.profiling::numeric*100>=p.profile_daily_limit::numeric*p.soft_percent)
    FROM public.warehouse_resource_policy p
    WHERE p.warehouse=engine AND u.warehouse=engine
      AND u.day=(clock_timestamp() AT TIME ZONE 'UTC')::date;
  END IF;
  PERFORM public.access_event(person_id,session_id,channel,client,request,
    CASE WHEN policy IS NULL THEN 'reset_warehouse_resources' ELSE 'set_warehouse_resources' END,
    engine,'allow','ok',prior,saved);
END;
$$;
REVOKE ALL ON FUNCTION public.warehouse_resource_apply(text,text,text,text,uuid,text,bigint,jsonb)
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT CREATE ON SCHEMA public TO access_owner;
ALTER FUNCTION public.warehouse_resource_apply(text,text,text,text,uuid,text,bigint,jsonb) OWNER TO access_owner;
REVOKE CREATE ON SCHEMA public FROM access_owner;
SET LOCAL ROLE access_owner;
GRANT EXECUTE ON FUNCTION public.warehouse_resource_apply(text,text,text,text,uuid,text,bigint,jsonb) TO api_rw;
RESET ROLE;
