CREATE TABLE "action_send_wait" (
	"send_id" uuid PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"calls" integer NOT NULL,
	"ran_ms" integer NOT NULL,
	CONSTRAINT "action_send_wait_state_check" CHECK ("action_send_wait"."state" is json object and octet_length("action_send_wait"."state") <= 8192),
	CONSTRAINT "action_send_wait_used_check" CHECK ("action_send_wait"."calls" >= 0 and "action_send_wait"."calls" <= 1000 and "action_send_wait"."ran_ms" >= 0 and "action_send_wait"."ran_ms" <= 3600000)
);
--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_state_check";--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_reason_check";--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_effect_check";--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "waits" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "wakes_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "waits_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "woken_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "wrote" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "paused_name" text;--> statement-breakpoint
ALTER TABLE "action_send_wait" ADD CONSTRAINT "action_send_wait_send_id_action_send_id_fk" FOREIGN KEY ("send_id") REFERENCES "public"."action_send"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "action_send_waiting_idx" ON "action_send" USING btree ("wakes_at") WHERE "action_send"."status" = 'waiting';--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_waits_check" CHECK (("action_send"."waits" = 0 and "action_send"."wakes_at" is null and "action_send"."waits_until" is null and "action_send"."woken_at" is null) or ("action_send"."waits" >= 1 and "action_send"."waits" <= 60 and "action_send"."started_at" is not null and "action_send"."wakes_at" is not null and "action_send"."waits_until" is not null and "action_send"."wakes_at" > "action_send"."started_at" and "action_send"."wakes_at" <= "action_send"."waits_until" and "action_send"."waits_until" <= "action_send"."started_at" + interval '1 hour' and ("action_send"."woken_at" is null or (isfinite("action_send"."woken_at") and "action_send"."woken_at" >= "action_send"."started_at"))));--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_paused_name_check" CHECK ("action_send"."paused_name" is null or ("action_send"."reason" is not null and "action_send"."reason" = 'paused'));--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_state_check" CHECK (("action_send"."status" = 'pending' and "action_send"."reason" is null and ("action_send"."started_at" is null or "action_send"."waits" > 0) and "action_send"."finished_at" is null) or ("action_send"."status" = 'waiting' and "action_send"."reason" is null and "action_send"."waits" > 0 and "action_send"."finished_at" is null) or ("action_send"."status" = 'sending' and "action_send"."reason" is null and "action_send"."started_at" is not null and "action_send"."finished_at" is null) or ("action_send"."status" = 'done' and "action_send"."reason" is null and "action_send"."started_at" is not null and "action_send"."finished_at" is not null) or ("action_send"."status" = 'failed' and "action_send"."reason" is not null and "action_send"."finished_at" is not null));--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_reason_check" CHECK ("action_send"."reason" is null or "action_send"."reason" in ('grant_expired','access_changed','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed','answer_refused','token_refused','token_changes','handler_failed','paused','wait_over'));--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_effect_check" CHECK ("action_send"."effect" is null or ("action_send"."effect" in ('none','part','all','unknown') and "action_send"."status" in ('done','failed') and ("action_send"."effect" <> 'all' or "action_send"."status" = 'done') and ("action_send"."effect" <> 'none' or ("action_send"."status" = 'failed' and "action_send"."reason" is distinct from 'sender_failed' and not "action_send"."wrote"))));
--> statement-breakpoint
-- Only the sender writes what a handler keeps and reads it, each through a function, and
-- backups leave the rows out, so pg_dump only locks the table.
REVOKE ALL ON TABLE public.action_send_wait FROM PUBLIC, backup_reader;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.action_send_wait TO backup_reader;
--> statement-breakpoint
-- When it looks again, how often it has and what ended it, for whoever may read the send.
GRANT SELECT(waits,wakes_at,wrote,paused_name) ON public.action_send TO api_rw;
--> statement-breakpoint
-- A handler ended its run with "look again later". The sender writes that down in place
-- of an end, once, for the send it holds. The time it wakes, or null where the action's
-- file allows no more: then nothing changes and the sender ends the send itself.
CREATE FUNCTION public.action_send_wait(send uuid,pause_seconds integer,total_seconds integer,most integer,
  kept_state text,calls_made integer,worked_ms integer,may_have_written boolean,ran jsonb) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE held public.action_send; observed timestamptz; last_look timestamptz; wakes timestamptz;
BEGIN
  SELECT * INTO held FROM public.action_send s WHERE s.id=send AND s.status='sending' FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS(SELECT FROM public.action_send_grant g WHERE g.send_id=send AND g.consumed_at IS NOT NULL) THEN
    RAISE no_data_found;
  END IF;
  IF (pause_seconds>=5 AND pause_seconds<total_seconds AND total_seconds<=3600 AND most BETWEEN 1 AND 60
      AND may_have_written IS NOT NULL AND jsonb_typeof(ran)='object') IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='action_send_waits_check';
  END IF;
  -- As the table's own checks. A row that fails one of those stands in the server's log.
  IF (kept_state IS JSON OBJECT AND octet_length(kept_state)<=8192
      AND calls_made BETWEEN 0 AND 1000 AND worked_ms BETWEEN 0 AND 3600000) IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='action_send_wait_state_check';
  END IF;
  observed=clock_timestamp();
  last_look=held.started_at+make_interval(secs=>total_seconds);
  wakes=observed+make_interval(secs=>pause_seconds);
  IF held.waits>=most OR wakes>last_look THEN
    -- The sender ends it next. What this run may have written counts from here on.
    UPDATE public.action_send x SET wrote=x.wrote OR may_have_written WHERE x.id=send;
    RETURN NULL;
  END IF;
  INSERT INTO public.action_send_wait AS w (send_id,state,calls,ran_ms) VALUES(send,kept_state,calls_made,worked_ms)
    ON CONFLICT (send_id) DO UPDATE SET state=excluded.state,calls=excluded.calls,ran_ms=excluded.ran_ms;
  -- What it did so far, for however it ends: a pause ends it with no sender at hand.
  INSERT INTO public.action_send_result AS r (send_id,run) VALUES(send,ran)
    ON CONFLICT (send_id) DO UPDATE SET run=excluded.run,kept_at=clock_timestamp();
  UPDATE public.action_send s SET status='waiting',waits=s.waits+1,wakes_at=wakes,waits_until=last_look,
      wrote=s.wrote OR may_have_written WHERE s.id=send;
  RETURN wakes;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_wait(uuid,integer,integer,integer,text,integer,integer,boolean,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_wait(uuid,integer,integer,integer,text,integer,integer,boolean,jsonb) TO sync_grant_consumer;
--> statement-breakpoint
-- What the last run left for this one, given once: it goes as it is read, and only while
-- the sender holds the send. So no second run begins from the same state.
CREATE FUNCTION public.action_send_wake(send uuid)
RETURNS TABLE(state text,calls integer,ran_ms integer,wrote boolean,run jsonb,step_now integer,steps_named integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH given AS (
    DELETE FROM public.action_send_wait w USING public.action_send s
      WHERE w.send_id=send AND s.id=send AND s.status='sending' AND s.waits>0
      RETURNING w.state,w.calls,w.ran_ms,s.wrote,s.step_now,s.step_counts
  )
  SELECT g.state,g.calls,g.ran_ms,g.wrote,
      (SELECT r.run FROM public.action_send_result r WHERE r.send_id=send),g.step_now,
      (SELECT coalesce(sum(each),0)::integer FROM unnest(g.step_counts) each)
    FROM given g
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_wake(uuid) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_wake(uuid) TO sync_grant_consumer;
--> statement-breakpoint
-- The action, its handler or what it calls is another one than when it began to wait.
CREATE FUNCTION public.action_send_release_changed(send uuid,wanted timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.action_send s SET status='failed',reason='connection_changed',finished_at=clock_timestamp()
    WHERE s.id=send AND s.status='pending' AND s.waits>0
      AND (s.release_wanted_at IS NULL OR s.release_wanted_at=wanted);
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_release_changed(uuid,timestamptz) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_release_changed(uuid,timestamptz) TO api_rw;
--> statement-breakpoint
-- As action_send_row_drop: whatever ends a send, what its handler kept goes with it.
CREATE FUNCTION public.action_send_wait_drop() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  DELETE FROM public.action_send_wait w WHERE w.send_id=NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_wait_drop() FROM public;
--> statement-breakpoint
CREATE TRIGGER action_send_wait_drop AFTER UPDATE OF status ON public.action_send
  FOR EACH ROW WHEN (NEW.status IN ('done','failed')) EXECUTE FUNCTION public.action_send_wait_drop();
--> statement-breakpoint
-- A wake is taken as a first run is: once, under a live grant and release, by a person
-- who still has everything they had. The first run's start stays what the send says.
CREATE OR REPLACE FUNCTION public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text) returns public.action_send
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare pending public.action_send; authorized public.action_send_grant; observed timestamptz; person jsonb;
begin
  select * into pending from public.action_send where id=send and status='pending' for update;
  if not found then return null; end if;
  select * into authorized from public.action_send_grant where send_id=send for update;
  observed=clock_timestamp();
  if not found or authorized.consumed_at is not null or
    (authorized.connection,authorized.operation,authorized.body_digest,authorized.operation_digest) is distinct from (connection_name,operation_name,digest,expected_operation_digest) then
    return null;
  end if;
  if pending.waits=0 and authorized.expires_at <= observed then
    update public.action_send set status='failed',reason='grant_expired',finished_at=observed where id=send;
    return null;
  end if;
  if pending.waits>0 then
    if pending.waits_until <= observed then
      update public.action_send set status='failed',reason='wait_over',finished_at=observed where id=send;
      return null;
    end if;
    -- What the last run left is in no backup. Without it nobody knows what was done.
    if not exists(select from public.action_send_wait w where w.send_id=send) then
      update public.action_send set status='failed',reason='sender_failed',finished_at=observed where id=send;
      return null;
    end if;
    -- The api gives each wake a grant, and this one has run out unused. It is asked again.
    if authorized.expires_at <= observed then return null; end if;
  end if;
  -- Before the grant is spent, so this run has surely done nothing. Where no earlier one may
  -- have, its part of a total no longer counts (action_total_used).
  if exists(select from public.paused p where p.name=pending.connection) then
    update public.action_send set status='failed',reason='paused',paused_name=pending.connection,finished_at=observed where id=send;
    return null;
  end if;
  -- The API decided with the roles the person had then; the assigned values are
  -- those the enqueue read right after. A send leaves only while they are not
  -- suspended and still hold all of them. A number is held while it is no lower.
  if pending.requested_by_kind='person' then
    person=public.access_person(pending.requested_by);
    if not exists(select from public."user" u where u.id=pending.requested_by and not u.banned)
      or not coalesce((select e.roles from public.audit_event e where e.id=authorized.audit_id)
        <@ array(select jsonb_array_elements_text(person->'roles')),false)
      or exists(select from jsonb_each(pending.requested_attributes) asked(name,had),
        lateral (select person->'attributes'->asked.name as has) today
        where not case
          when jsonb_typeof(had) is distinct from jsonb_typeof(has) then false
          when jsonb_typeof(had)='number' then has::numeric >= had::numeric
          else had <@ has end) then
      update public.action_send set status='failed',reason='access_changed',finished_at=observed where id=send;
      return null;
    end if;
  end if;
  -- One that waits for a release stays pending until it has a live one.
  if pending.needs_release and (pending.released_until is null or pending.released_until <= observed) then
    return null;
  end if;
  update public.action_send_grant set consumed_at=observed where send_id=send;
  update public.action_send set status='sending',started_at=coalesce(started_at,observed),
    woken_at=case when waits>0 then observed end where id=send returning * into pending;
  return pending;
end $$;
--> statement-breakpoint
-- The sender's next send. It ends what waited past its time and wakes what is due.
CREATE OR REPLACE FUNCTION public.action_send_next() RETURNS TABLE(id uuid,connection text,waits boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE observed timestamptz=clock_timestamp(); wanted uuid; busy integer; ready public.action_send;
BEGIN
  WITH ended AS MATERIALIZED (
    SELECT s.id FROM public.action_send s JOIN public.action_send_grant g ON g.send_id=s.id
      WHERE s.status='pending' AND s.waits=0 AND g.expires_at<=observed
      ORDER BY s.requested_at,s.id LIMIT 100 FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.action_send s SET status='failed',reason='grant_expired',finished_at=observed
    FROM ended WHERE s.id=ended.id;
  -- A wake joins the queue at the moment it was due. Its grant is spent, and only the
  -- api's release gives another, so everything is asked again as for a first take.
  WITH due AS MATERIALIZED (
    SELECT s.id FROM public.action_send s WHERE s.status='waiting' AND s.wakes_at<=observed
      ORDER BY s.wakes_at,s.id LIMIT 100 FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.action_send s SET status='pending',needs_release=true,released_until=NULL,release_wanted_at=NULL
    FROM due WHERE s.id=due.id;
  WITH late AS MATERIALIZED (
    SELECT s.id FROM public.action_send s WHERE s.status='pending' AND s.waits_until<=observed
      ORDER BY s.wakes_at,s.id LIMIT 100 FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.action_send s SET status='failed',reason='wait_over',finished_at=observed
    FROM late WHERE s.id=late.id;
  SELECT count(*) INTO busy FROM public.action_send s WHERE s.status='pending' AND s.needs_release
    AND (s.released_until>observed OR s.release_wanted_at>observed-interval '10 seconds');
  FOR wanted IN
    WITH due AS MATERIALIZED (
      SELECT s.id FROM public.action_send s WHERE s.status='pending' AND s.needs_release
        AND (s.released_until IS NULL OR s.released_until<=observed)
        AND (s.release_wanted_at IS NULL OR s.release_wanted_at<=observed-interval '10 seconds')
        ORDER BY s.release_wanted_at NULLS FIRST,coalesce(s.wakes_at,s.requested_at),s.id LIMIT greatest(5-busy,0)
        FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE public.action_send s SET release_wanted_at=observed FROM due WHERE s.id=due.id RETURNING s.id
  LOOP
    PERFORM pg_notify('action_release',wanted::text);
  END LOOP;
  SELECT s.* INTO ready FROM public.action_send s
    WHERE s.status='pending' AND (NOT s.needs_release OR s.released_until>observed)
    ORDER BY coalesce(s.wakes_at,s.requested_at),s.id LIMIT 1;
  RETURN QUERY SELECT ready.id,ready.connection,EXISTS(SELECT FROM public.action_send s
    WHERE s.status='pending' AND s.needs_release AND s.release_wanted_at>observed-interval '3 seconds'
      AND (ready.id IS NULL OR (coalesce(s.wakes_at,s.requested_at),s.id)<(coalesce(ready.wakes_at,ready.requested_at),ready.id)));
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.action_send_release_wanted()
RETURNS TABLE(id uuid,wanted text,action text,connection text,operation text,operation_digest text,
  action_entity text,entity_key text,fields jsonb,units jsonb,requested_by text,requested_by_kind text,
  via text,client_id text,session_id text,request_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.id,s.release_wanted_at::text,s.action,s.connection,s.operation,s.operation_digest,
      s.action_entity,s.entity_key,s.fields,s.decided_units,s.requested_by,s.requested_by_kind,
      e.via,e.client_id,e.session_id,e.request_id
    FROM public.action_send s JOIN public.action_send_grant g ON g.send_id=s.id
      JOIN public.audit_event e ON e.id=g.audit_id
    WHERE s.status='pending' AND s.needs_release AND s.release_wanted_at IS NOT NULL
      AND CASE WHEN s.waits>0 THEN s.waits_until>clock_timestamp() ELSE g.expires_at>clock_timestamp() END
    ORDER BY s.release_wanted_at,coalesce(s.wakes_at,s.requested_at),s.id LIMIT 20
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.action_send_release(send uuid,wanted timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE observed timestamptz;
BEGIN
  UPDATE public.action_send s SET released_until=clock_timestamp()+interval '30 seconds',release_wanted_at=NULL
    WHERE s.id=send AND s.status='pending' AND s.needs_release AND s.release_wanted_at=wanted
      AND CASE WHEN s.waits>0 THEN s.waits_until>clock_timestamp()
        ELSE EXISTS(SELECT FROM public.action_send_grant g WHERE g.send_id=s.id AND g.expires_at>clock_timestamp()) END;
  IF NOT FOUND THEN RETURN false; END IF;
  -- Each wake leaves on a grant of its own, which only this answer gives. One reading of the
  -- clock: a grant may live ten minutes, and not a microsecond more.
  observed=clock_timestamp();
  UPDATE public.action_send_grant g SET issued_at=observed,expires_at=observed+interval '10 minutes',consumed_at=NULL
    FROM public.action_send s WHERE g.send_id=send AND s.id=send AND s.waits>0;
  PERFORM pg_notify('action_send',send::text);
  RETURN true;
END $$;
--> statement-breakpoint
-- As before, and it says which of them was paused.
CREATE OR REPLACE FUNCTION public.action_send_pause(send uuid,connections text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.action_send s SET status='failed',reason='paused',finished_at=clock_timestamp(),paused_name=held.name
    FROM (SELECT p.name FROM public.paused p WHERE p.name=ANY(connections)
        OR p.name=(SELECT o.connection FROM public.action_send o WHERE o.id=send)
      ORDER BY p.name LIMIT 1) held
    WHERE s.id=send AND s.status='pending';
  RETURN FOUND;
END $$;
--> statement-breakpoint
-- What a pause would end, one that waits for its next look included.
CREATE OR REPLACE FUNCTION public.action_send_waiting(connection_name text,handler_actions text[]) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT count(*)::integer FROM public.action_send s
    WHERE s.status IN ('pending','waiting') AND (s.connection=connection_name OR s.action=ANY(handler_actions))
$$;
--> statement-breakpoint
-- As before, from the start of the run that is on.
CREATE OR REPLACE FUNCTION public.action_send_recover() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.action_send SET status='failed',reason='sender_failed',finished_at=clock_timestamp()
    WHERE status='sending' AND coalesce(woken_at,started_at)<clock_timestamp()-make_interval(secs=>60+coalesce(run_seconds,0));
  DELETE FROM public.action_send_result WHERE kept_at<clock_timestamp()-interval '24 hours'
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.action_send_finish(send uuid,result text,failure_reason text,answer jsonb,ran jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM public.action_send_finish(send,result,failure_reason);
  -- A run that waited has left its calls there, and this record holds them too.
  INSERT INTO public.action_send_result AS r (send_id,result,run) VALUES(send,answer,ran)
    ON CONFLICT (send_id) DO UPDATE SET result=excluded.result,run=excluded.run,kept_at=clock_timestamp();
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.delivery_reconcile(expected_project text, expected_digest text) returns integer
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare deployed public.delivery_configuration; observed timestamptz; affected integer; total integer; messages integer; expired integer;
  ended record; channels integer=0; past integer;
begin
  -- Nothing from a destination is kept past a day, whatever is deployed, also
  -- where the project no longer has a connection action and no lane runs.
  delete from public.action_send_result r where r.send_id in (
    select send_id from public.action_send_result where kept_at<clock_timestamp()-interval '24 hours'
    order by kept_at limit 1000 for update skip locked);
  select * into deployed from public.delivery_configuration
    where singleton and project_name=expected_project and digest=expected_digest for share;
  if not found then return 0; end if;
  observed=clock_timestamp();
  -- Lock the same row as take before deciding. Fresh in-flight work retains
  -- its consumed grant and can finish; terminal rows never become pending.
  with candidates as materialized (
    select s.id,case when s.status='sending' then 'sender_failed'
      when not (s.action||'/'||s.connection||'/'||s.operation||'/'||s.operation_digest)=any(deployed.action_bindings)
        then 'connection_changed' when s.waits>0 then 'wait_over' else 'grant_expired' end as reason
    from public.action_send s
    where (s.status='sending' and coalesce(s.woken_at,s.started_at)<observed-make_interval(secs=>60+coalesce(s.run_seconds,0)))
      or (s.status='pending' and (
        not (s.action||'/'||s.connection||'/'||s.operation||'/'||s.operation_digest)=any(deployed.action_bindings)
        or (s.waits=0 and exists(select from public.action_send_grant g where g.send_id=s.id and g.expires_at<=observed))
        or s.waits_until<=observed))
      -- One that waits for its next look ends when that is due, not before. No lane may
      -- run to wake it: a project can have dropped its last connection action.
      or (s.status='waiting' and (s.waits_until<=observed or (s.wakes_at<=observed
        and not (s.action||'/'||s.connection||'/'||s.operation||'/'||s.operation_digest)=any(deployed.action_bindings))))
    order by s.requested_at,s.id limit 100 for update of s skip locked
  )
  update public.action_send s set status='failed',reason=c.reason,finished_at=observed
    from candidates c where s.id=c.id;
  get diagnostics total=row_count;
  with candidates as materialized (
    select d.notification_id,d.channel,case when d.status='sending' then 'sender_failed' else 'channel_disabled' end as reason
    from public.notification_delivery d
    where (d.status='pending' and not d.channel=any(deployed.channels))
      or (d.status='sending' and d.attempted_at<observed-interval '1 minute')
    order by d.due_at,d.notification_id,d.channel limit 100 for update of d skip locked
  )
  update public.notification_delivery d set status='failed',reason=c.reason
    from candidates c where (d.notification_id,d.channel)=(c.notification_id,c.channel);
  get diagnostics affected=row_count;
  -- The same for alert messages. The lane may no longer run to do it: a project that
  -- turned its last channel off has none.
  with candidates as materialized (
    select e.message_id,e.sequence,case when e.status='sending' then 'sender_failed' else 'channel_disabled' end as reason
    from public.alert_message_event e
    where (e.status='pending' and not e.channel=any(deployed.channels))
      or (e.status='sending' and e.attempted_at<observed-interval '1 minute')
    order by e.due_at,e.message_id,e.sequence limit 100 for update of e skip locked
  )
  update public.alert_message_event e set status='failed',reason=c.reason,review_pending=false,payload=null
    from candidates c where (e.message_id,e.sequence)=(c.message_id,c.sequence);
  get diagnostics messages=row_count;
  -- A message keeps the values it showed so that later checks know them. A period is a
  -- day, a week or a month, so 90 days after its first day no check needs them.
  with candidates as materialized (
    select m.id from public.alert_message m
    where m.period<(observed at time zone 'UTC')::date-90 and m.created_at<observed-interval '90 days'
    order by m.period,m.id limit 100 for update of m skip locked
  )
  delete from public.alert_message m using candidates c where m.id=c.id;
  get diagnostics expired=row_count;
  -- The project turned Slack off, or no sender took the message for two days. Turning Slack
  -- off is a choice and needs no notice; the other does.
  for ended in with candidates as materialized (
    select e.channel,e.rule,e.period,e.sequence,
      case when 'slack'=any(deployed.channels) then 'expired' else 'channel_disabled' end as reason
    from public.alert_channel_event e
    where e.status='pending' and (not 'slack'=any(deployed.channels) or e.created_at<observed-interval '48 hours')
    order by e.created_at limit 100 for update of e skip locked
  )
  update public.alert_channel_event e set status='failed',reason=c.reason,not_before=null
    from candidates c where (e.channel,e.rule,e.period,e.sequence)=(c.channel,c.rule,c.period,c.sequence)
    returning e.channel,e.rule,e.reason,e.state->>'metric' as metric
  loop
    channels=channels+1;
    if ended.reason<>'channel_disabled' then
      perform public.alert_channel_notice(ended.channel,ended.rule,ended.metric,ended.reason);
    end if;
  end loop;
  -- One lost while sending ends as at the lane's next claim.
  for ended in select e.handle,case when e.released_at is null then 'not_reviewed' else 'sender_failed' end as reason
    from public.alert_channel_event e where e.status='sending' and e.attempted_at<observed-interval '1 minute'
    order by e.attempted_at limit 100 for update skip locked
  loop
    channels=channels+1;
    perform public.alert_channel_end(ended.handle,ended.reason);
  end loop;
  with candidates as materialized (
    select e.channel,e.rule,e.period,e.sequence from public.alert_channel_event e
    where e.period<(observed at time zone 'UTC')::date-90 and e.created_at<observed-interval '90 days'
      and e.status not in ('pending','sending')
    order by e.created_at limit 100 for update of e skip locked
  )
  delete from public.alert_channel_event e using candidates c
    where (e.channel,e.rule,e.period,e.sequence)=(c.channel,c.rule,c.period,c.sequence);
  get diagnostics past=row_count;
  return total+affected+messages+expired+channels+past;
end $$;
--> statement-breakpoint
-- As before, and what an earlier run may have done counts however the send ends.
CREATE OR REPLACE FUNCTION public.action_total_used(action_name text,total_name text,unit_name text,caller_kind text,
  caller_id text,only_person boolean,window_seconds integer,up_to timestamptz DEFAULT NULL) RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE observed timestamptz=clock_timestamp();
BEGIN
  -- A question that is not whole would find too little, and 0 allows most.
  IF (action_name IS NULL OR total_name IS NULL OR unit_name IS NULL OR caller_kind IS NULL
      OR caller_id IS NULL OR only_person IS NULL OR window_seconds IS NULL OR window_seconds<3600
      OR window_seconds>2678400) THEN
    RAISE check_violation USING CONSTRAINT='action_total_question_check';
  END IF;
  RETURN (SELECT coalesce(sum(t.amount),0) FROM public.action_total t
      LEFT JOIN public.action_send s ON s.id=t.send_id
    WHERE t.action=action_name AND t.total=total_name AND t.unit=unit_name
      AND (NOT only_person OR (t.requested_by_kind=caller_kind AND t.requested_by=caller_id))
      AND t.reserved_at>observed-make_interval(secs=>window_seconds)
      AND (up_to IS NULL OR t.reserved_at<=up_to)
      AND (t.settled_at IS NOT NULL OR t.expires_at>observed)
      AND (s.status='failed' AND s.reason IS DISTINCT FROM 'sender_failed' AND NOT s.wrote) IS NOT TRUE);
END $$;
--> statement-breakpoint
-- As before, and one whose handler waits counts, or one caller could fill the only lane.
CREATE OR REPLACE FUNCTION public.action_send_enqueue(action_name text,connection_name text,operation_name text,
  entity text,checked_fields jsonb,caller_kind text,caller_id text,caller_roles text[],caller_via text,
  caller_client text,caller_session text,request uuid,dataset_name text,declared_fields jsonb,declared_operation_digest text,
  declared_entity text,declared_key text,declared_datasets text[],press uuid,declared_run_seconds integer,
  require_release boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE send uuid; earlier record;
BEGIN
  IF press IS NULL THEN
    RAISE check_violation USING CONSTRAINT='action_send_press_missing';
  END IF;
  -- An action about nothing the warehouse holds names no entity and no dataset.
  IF declared_entity IS NULL THEN
    IF dataset_name IS NOT NULL OR declared_key IS NOT NULL OR cardinality(declared_datasets) IS DISTINCT FROM 0 THEN
      RAISE check_violation USING CONSTRAINT='action_send_scope_check';
    END IF;
  ELSIF (dataset_name=ANY(declared_datasets)) IS DISTINCT FROM true THEN
    RAISE check_violation USING CONSTRAINT='action_send_scope_check';
  END IF;
  -- One at a time per caller, so a repeat finds the first and sends that arrive
  -- together are counted together.
  PERFORM pg_advisory_xact_lock(hashtextextended('action_send:'||caller_kind||':'||caller_id,0));
  SELECT p.send,p.same INTO earlier
    FROM public.action_send_pressed(caller_kind,caller_id,press,action_name,entity,checked_fields) p;
  -- A repeat changes nothing of the first send, its release included.
  IF FOUND THEN
    IF earlier.same THEN RETURN earlier.send; END IF;
    RAISE check_violation USING CONSTRAINT='action_send_press_used';
  END IF;
  IF (SELECT count(*) FROM public.action_send s JOIN public.action_send_grant g ON g.send_id=s.id
      WHERE s.requested_by_kind=caller_kind AND s.requested_by=caller_id
        AND ((s.status='pending' AND g.expires_at>clock_timestamp()) OR s.status='waiting'
          OR (s.status IN ('pending','sending') AND s.waits>0))) >= 20 THEN
    RAISE check_violation USING CONSTRAINT='action_send_waiting_check';
  END IF;
  send=public.action_send_enqueue(action_name,connection_name,operation_name,entity,checked_fields,caller_kind,caller_id,
    caller_roles,caller_via,caller_client,caller_session,request,dataset_name,declared_fields,declared_operation_digest);
  UPDATE public.action_send SET action_entity=declared_entity,key_dimension=declared_key,
    required_datasets=declared_datasets,press_id=press,run_seconds=declared_run_seconds,
    -- Only a clear no leaves without one.
    needs_release=require_release IS DISTINCT FROM false,
    -- Read here, a moment after the api read what it decided with. A value lost in
    -- between is not missed by the take; a send with a release is asked about again.
    requested_attributes=CASE WHEN caller_kind='person' THEN public.access_person(caller_id)->'attributes' END
    WHERE id=send;
  RETURN send;
END $$;

