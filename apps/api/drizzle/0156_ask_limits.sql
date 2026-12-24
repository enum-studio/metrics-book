CREATE TABLE "ask_in_search_limit" (
	"scope" text NOT NULL,
	"person_id" text,
	"micro_usd" bigint,
	"set_by" text,
	"set_at" timestamp with time zone,
	CONSTRAINT "ask_in_search_limit_scope_check" CHECK ("ask_in_search_limit"."scope" in ('project_day', 'project_month', 'person_month')),
	CONSTRAINT "ask_in_search_limit_person_check" CHECK ("ask_in_search_limit"."person_id" is null or "ask_in_search_limit"."scope" = 'person_month'),
	CONSTRAINT "ask_in_search_limit_amount_check" CHECK ("ask_in_search_limit"."micro_usd" >= 0 and "ask_in_search_limit"."micro_usd" <= '10000000000'::bigint)
);
--> statement-breakpoint
CREATE TABLE "ask_in_search_use" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"person_id" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"purpose" text DEFAULT 'ask' NOT NULL,
	"request_id" uuid NOT NULL,
	"hold_micro_usd" bigint NOT NULL,
	"cost_micro_usd" bigint,
	"input_tokens" integer,
	"cache_write_tokens" integer,
	"cache_read_tokens" integer,
	"output_tokens" integer,
	"outcome" text,
	"whole" boolean,
	"marked_right" boolean,
	"duration_ms" integer,
	CONSTRAINT "ask_in_search_use_provider_check" CHECK ("ask_in_search_use"."provider" in ('anthropic', 'openai', 'gemini')),
	CONSTRAINT "ask_in_search_use_purpose_check" CHECK ("ask_in_search_use"."purpose" = 'ask'),
	CONSTRAINT "ask_in_search_use_money_check" CHECK ("ask_in_search_use"."hold_micro_usd" >= 0 and "ask_in_search_use"."cost_micro_usd" >= 0),
	CONSTRAINT "ask_in_search_use_tokens_check" CHECK ("ask_in_search_use"."input_tokens" >= 0 and "ask_in_search_use"."cache_write_tokens" >= 0 and "ask_in_search_use"."cache_read_tokens" >= 0 and "ask_in_search_use"."output_tokens" >= 0 and "ask_in_search_use"."duration_ms" >= 0),
	CONSTRAINT "ask_in_search_use_outcome_check" CHECK ("ask_in_search_use"."outcome" in ('found', 'made', 'none', 'refused', 'cut_off', 'unreadable', 'unavailable'))
);
--> statement-breakpoint
ALTER TABLE "ask_in_search_limit" ADD CONSTRAINT "ask_in_search_limit_person_id_user_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ask_in_search_limit_default_key" ON "ask_in_search_limit" USING btree ("scope") WHERE "ask_in_search_limit"."person_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "ask_in_search_limit_person_key" ON "ask_in_search_limit" USING btree ("person_id") WHERE "ask_in_search_limit"."person_id" is not null;--> statement-breakpoint
CREATE INDEX "ask_in_search_use_at_idx" ON "ask_in_search_use" USING btree ("at");--> statement-breakpoint
CREATE INDEX "ask_in_search_use_person_at_idx" ON "ask_in_search_use" USING btree ("person_id","at");
--> statement-breakpoint
REVOKE ALL ON public.ask_in_search_use,public.ask_in_search_limit
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT SELECT ON public.ask_in_search_use,public.ask_in_search_limit TO api_rw;
GRANT SELECT,MAINTAIN ON public.ask_in_search_use,public.ask_in_search_limit TO backup_reader;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.ask_in_search_limit TO access_owner;
--> statement-breakpoint
-- Where the limits start (decision 10): USD 1 a day and 10 a month for the
-- project, 2 a month for each person. No limit is never where one starts.
INSERT INTO public.ask_in_search_limit(scope,micro_usd) VALUES
  ('project_day',1000000),('project_month',10000000),('person_month',2000000);
--> statement-breakpoint
-- A day and a month start at 00:00 UTC, whatever zone the session is in.
CREATE FUNCTION public.ask_in_search_since(observed timestamptz, unit text)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT date_trunc(unit, observed AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
$$;
--> statement-breakpoint
-- All AI spend since a time: what each ask cost or still holds, and every
-- search embedding.
CREATE FUNCTION public.ask_in_search_project_spent(since timestamptz)
RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT (coalesce((SELECT sum(coalesce(u.cost_micro_usd,u.hold_micro_usd))
      FROM public.ask_in_search_use u WHERE u.at>=since),0)
    + coalesce((SELECT sum(e.cost_micro_usd)
      FROM public.embedding_usage e WHERE e.at>=since),0))::bigint
$$;
--> statement-breakpoint
-- What search's own embeddings, of the queries people type, came to since a
-- time. They get at most a fifth of the project's day and month, so that
-- searching alone cannot stop Ask AI for everyone.
CREATE FUNCTION public.ask_in_search_search_spent(since timestamptz)
RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT coalesce(sum(e.cost_micro_usd),0)::bigint
    FROM public.embedding_usage e WHERE e.purpose='query' AND e.at>=since
$$;
--> statement-breakpoint
-- Whether the limits leave anything for one more search embedding: what search
-- asks before it sends one. It holds nothing, so searches in flight at once can
-- pass their share by what they cost. A limit that is missing leaves nothing.
CREATE FUNCTION public.ask_in_search_search_open()
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT count(*)=2 AND bool_and(l.micro_usd IS NULL OR (
      public.ask_in_search_project_spent(s.since) < l.micro_usd
      AND public.ask_in_search_search_spent(s.since) < l.micro_usd/5))
  FROM public.ask_in_search_limit l
  CROSS JOIN LATERAL (SELECT public.ask_in_search_since(clock_timestamp(),
    CASE l.scope WHEN 'project_day' THEN 'day' ELSE 'month' END) AS since) s
  WHERE l.person_id IS NULL AND l.scope IN ('project_day','project_month')
$$;
--> statement-breakpoint
-- Checks every limit and holds the most a call can cost, in one transaction.
-- Calls wait for each other on the project's day row, so together they cannot
-- pass a limit one alone could not. A person has one question in flight: a row
-- with no outcome, younger than the call's 20 second deadline and a margin for
-- settling it. An older one is a process that died, and blocks nobody. It is
-- named before the limits, because what it holds counts against them until it
-- settles. Of the limits, the one that lasts longest is named.
CREATE FUNCTION public.ask_in_search_reserve(
  person text, vendor text, asked text, hold bigint, request uuid,
  OUT use_id uuid, OUT refused text
) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  day_limit bigint; month_limit bigint; person_limit bigint;
  observed timestamptz; month_start timestamptz;
BEGIN
  IF person IS NULL OR hold IS NULL OR hold<=0 THEN
    RAISE invalid_parameter_value;
  END IF;
  -- The sums below must see what was held while this call waited for the lock;
  -- a stricter transaction reads from before it, and calls would pass a limit.
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE invalid_transaction_state;
  END IF;
  SELECT l.micro_usd INTO day_limit FROM public.ask_in_search_limit l
    WHERE l.scope='project_day' AND l.person_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN refused:='project_day'; RETURN; END IF;
  observed := clock_timestamp();
  IF EXISTS(SELECT FROM public.ask_in_search_use u WHERE u.person_id=person
      AND u.at>observed-interval '30 seconds' AND u.outcome IS NULL) THEN
    refused:='in_flight'; RETURN;
  END IF;
  month_start := public.ask_in_search_since(observed,'month');
  SELECT l.micro_usd INTO person_limit FROM public.ask_in_search_limit l
    WHERE l.person_id=person;
  IF NOT FOUND THEN
    SELECT l.micro_usd INTO person_limit FROM public.ask_in_search_limit l
      WHERE l.scope='person_month' AND l.person_id IS NULL;
    IF NOT FOUND THEN refused:='person_month'; RETURN; END IF;
  END IF;
  IF person_limit IS NOT NULL AND hold + coalesce((
      SELECT sum(coalesce(u.cost_micro_usd,u.hold_micro_usd))
      FROM public.ask_in_search_use u WHERE u.person_id=person AND u.at>=month_start
    ),0) > person_limit THEN
    refused:='person_month'; RETURN;
  END IF;
  SELECT l.micro_usd INTO month_limit FROM public.ask_in_search_limit l
    WHERE l.scope='project_month' AND l.person_id IS NULL;
  IF NOT FOUND OR (month_limit IS NOT NULL AND
      hold + public.ask_in_search_project_spent(month_start) > month_limit) THEN
    refused:='project_month'; RETURN;
  END IF;
  IF day_limit IS NOT NULL AND hold + public.ask_in_search_project_spent(
      public.ask_in_search_since(observed,'day')) > day_limit THEN
    refused:='project_day'; RETURN;
  END IF;
  INSERT INTO public.ask_in_search_use(at,person_id,provider,model,request_id,hold_micro_usd)
    VALUES(observed,person,vendor,asked,request,hold) RETURNING id INTO use_id;
END $$;
--> statement-breakpoint
-- Writes what a held call came to, once. With no cost the hold stays and
-- counts as spent: a timeout, or an answer that reports no usage. A cost of 0
-- releases it: the request never left, or was refused without billing.
CREATE FUNCTION public.ask_in_search_settle(
  held uuid, answered text, input int, cache_write int, cache_read int,
  output int, cost bigint, result text, was_whole boolean, took int
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF result IS NULL THEN RAISE invalid_parameter_value; END IF;
  UPDATE public.ask_in_search_use u SET
    model=coalesce(answered,u.model), input_tokens=input,
    cache_write_tokens=cache_write, cache_read_tokens=cache_read,
    output_tokens=output, cost_micro_usd=cost, outcome=result,
    whole=was_whole, duration_ms=took
  WHERE u.id=held AND u.outcome IS NULL;
  RETURN FOUND;
END $$;
--> statement-breakpoint
-- The person's Yes or No under an answer: on their own settled row only.
CREATE FUNCTION public.ask_in_search_rate(held uuid, person text, was_right boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF was_right IS NULL THEN RAISE invalid_parameter_value; END IF;
  UPDATE public.ask_in_search_use u SET marked_right=was_right
  WHERE u.id=held AND u.person_id=person AND u.outcome IS NOT NULL;
  RETURN FOUND;
END $$;
--> statement-breakpoint
-- The one way a limit changes: a live administrator's own session, with the
-- value before and after in the audit. Each change names a line by scope and
-- person, and sets its amount (null is no limit) or removes a person's line.
CREATE FUNCTION public.ask_in_search_limit_apply(
  actor text, session_id text, channel text, client text, request uuid, changes jsonb
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  change jsonb; line text; named text; prior jsonb := '[]'; saved jsonb := '[]'; held jsonb;
BEGIN
  PERFORM public.lock_access_state();
  IF channel IS NULL OR channel NOT IN ('web','cli') OR NOT EXISTS(
    SELECT FROM public.session s JOIN public."user" u ON u.id=s.user_id
    WHERE s.id=session_id AND u.id=actor AND s.expires_at>clock_timestamp() AND NOT u.banned
    FOR SHARE OF s,u
  ) OR EXISTS(SELECT FROM public.access_impersonation a WHERE a.target_session_id=session_id)
    OR NOT coalesce(public.access_person(actor)->'roles' ? 'admin',false) THEN
    RAISE EXCEPTION 'Live original admin session required'
      USING errcode='42501',constraint='ask_in_search_admin_check';
  END IF;
  IF jsonb_typeof(changes) IS DISTINCT FROM 'array' OR jsonb_array_length(changes)=0 THEN
    RAISE invalid_parameter_value;
  END IF;
  -- Waits for calls being reserved, so none is judged against half a change.
  PERFORM FROM public.ask_in_search_limit l
    WHERE l.scope='project_day' AND l.person_id IS NULL FOR UPDATE;
  FOR change IN SELECT value FROM jsonb_array_elements(changes) LOOP
    line := change->>'scope';
    named := change->>'person_id';
    SELECT to_jsonb(l)-array['set_by','set_at'] INTO held FROM public.ask_in_search_limit l
      WHERE l.scope=line AND l.person_id IS NOT DISTINCT FROM named;
    prior := prior || coalesce(held,
      jsonb_build_object('scope',line,'person_id',named,'absent',true));
    IF coalesce((change->>'remove')::boolean,false) THEN
      IF named IS NULL THEN RAISE invalid_parameter_value; END IF;
      DELETE FROM public.ask_in_search_limit l WHERE l.person_id=named;
      saved := saved || jsonb_build_object('scope',line,'person_id',named,'absent',true);
    ELSE
      IF NOT change ? 'micro_usd' THEN RAISE invalid_parameter_value; END IF;
      IF named IS NULL THEN
        INSERT INTO public.ask_in_search_limit(scope,micro_usd,set_by,set_at)
          VALUES(line,(change->>'micro_usd')::bigint,actor,clock_timestamp())
          ON CONFLICT (scope) WHERE person_id IS NULL
          DO UPDATE SET micro_usd=excluded.micro_usd,set_by=excluded.set_by,set_at=excluded.set_at;
      ELSE
        INSERT INTO public.ask_in_search_limit(scope,person_id,micro_usd,set_by,set_at)
          VALUES(line,named,(change->>'micro_usd')::bigint,actor,clock_timestamp())
          ON CONFLICT (person_id) WHERE person_id IS NOT NULL
          DO UPDATE SET micro_usd=excluded.micro_usd,set_by=excluded.set_by,set_at=excluded.set_at;
      END IF;
      SELECT to_jsonb(l)-array['set_by','set_at'] INTO held FROM public.ask_in_search_limit l
        WHERE l.scope=line AND l.person_id IS NOT DISTINCT FROM named;
      saved := saved || held;
    END IF;
  END LOOP;
  PERFORM public.access_event(actor,session_id,channel,client,request,
    'set_ask_limits','ask_in_search','allow','ok',prior,saved);
END $$;
--> statement-breakpoint
-- The retention job's one way to the ledger: it removes rows older than 90
-- days and no other, so it cannot open a limit, which reads this month only.
CREATE FUNCTION public.ask_in_search_forget()
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE gone bigint;
BEGIN
  DELETE FROM public.ask_in_search_use u WHERE u.at<clock_timestamp()-interval '90 days';
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.ask_in_search_forget() FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT EXECUTE ON FUNCTION public.ask_in_search_forget() TO jobs_rw;
REVOKE ALL ON FUNCTION public.ask_in_search_since(timestamptz,text),
  public.ask_in_search_project_spent(timestamptz),
  public.ask_in_search_search_spent(timestamptz),public.ask_in_search_search_open(),
  public.ask_in_search_reserve(text,text,text,bigint,uuid),
  public.ask_in_search_settle(uuid,text,int,int,int,int,bigint,text,boolean,int),
  public.ask_in_search_rate(uuid,text,boolean),
  public.ask_in_search_limit_apply(text,text,text,text,uuid,jsonb)
  FROM PUBLIC,api_rw,jobs_rw,backup_reader;
GRANT EXECUTE ON FUNCTION public.ask_in_search_since(timestamptz,text),
  public.ask_in_search_project_spent(timestamptz),
  public.ask_in_search_search_spent(timestamptz),public.ask_in_search_search_open(),
  public.ask_in_search_reserve(text,text,text,bigint,uuid),
  public.ask_in_search_settle(uuid,text,int,int,int,int,bigint,text,boolean,int),
  public.ask_in_search_rate(uuid,text,boolean)
  TO api_rw;
GRANT CREATE ON SCHEMA public TO access_owner;
ALTER FUNCTION public.ask_in_search_limit_apply(text,text,text,text,uuid,jsonb) OWNER TO access_owner;
REVOKE CREATE ON SCHEMA public FROM access_owner;
SET LOCAL ROLE access_owner;
GRANT EXECUTE ON FUNCTION public.ask_in_search_limit_apply(text,text,text,text,uuid,jsonb) TO api_rw;
RESET ROLE;
