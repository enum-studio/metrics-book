ALTER TABLE "action_send" DROP CONSTRAINT "action_send_steps_check";--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "continues" uuid;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "chain_id" uuid;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "continued" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "continue_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_continues_fk" FOREIGN KEY ("continues") REFERENCES "public"."action_send"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_chain_id_fk" FOREIGN KEY ("chain_id") REFERENCES "public"."action_send"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "action_send_continues_idx" ON "action_send" USING btree ("continues") WHERE "action_send"."continues" is not null;--> statement-breakpoint
CREATE INDEX "action_send_continue_until_idx" ON "action_send" USING btree ("continue_until") WHERE "action_send"."continue_until" is not null;--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_continues_check" CHECK (("action_send"."continues" is null and "action_send"."chain_id" is null and "action_send"."continued" = 0) or ("action_send"."continues" is not null and "action_send"."chain_id" is not null and "action_send"."continues" <> "action_send"."id" and "action_send"."chain_id" <> "action_send"."id" and "action_send"."continued" >= 1 and "action_send"."continued" <= 5 and "action_send"."requested_by_kind" = 'person'));--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_continue_until_check" CHECK ("action_send"."continue_until" is null or ("action_send"."status" = 'failed' and "action_send"."reason" = 'destination_refused' and "action_send"."started_at" is not null and "action_send"."continued" < 5 and "action_send"."requested_by_kind" = 'person' and "action_send"."continue_until" > "action_send"."finished_at" and "action_send"."continue_until" <= "action_send"."finished_at" + interval '24 hours'));--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_steps_check" CHECK (("action_send"."step_names" is null and "action_send"."step_counts" is null and "action_send"."step_now" is null and "action_send"."step_before" is null) or ("action_send"."step_names" is not null and "action_send"."step_counts" is not null and cardinality("action_send"."step_names") between 1 and 20 and array_position("action_send"."step_names", null) is null and array_position("action_send"."step_names", '') is null and length(array_to_string("action_send"."step_names", '')) <= 1200 and cardinality("action_send"."step_counts") = cardinality("action_send"."step_names") and array_position("action_send"."step_counts", null) is null and 0 <= all("action_send"."step_counts") and 1000 * ("action_send"."continued" + 1) >= all("action_send"."step_counts") and ("action_send"."step_now" is null or ("action_send"."step_now" >= 1 and "action_send"."step_now" <= cardinality("action_send"."step_names"))) and ("action_send"."step_before" is null or (("action_send"."step_now" is not null or "action_send"."continues" is not null) and "action_send"."step_before" >= 1 and "action_send"."step_before" <= cardinality("action_send"."step_names")))));
--> statement-breakpoint
-- Whether a person still holds what they had when a send was queued: they are not
-- suspended, have every role the api decided with, and every value they were assigned. A
-- number is held while it is no lower. Asked as a send is taken and as one is continued.
CREATE FUNCTION public.action_send_held(send uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE asked public.action_send; person jsonb;
BEGIN
  SELECT * INTO asked FROM public.action_send s WHERE s.id=send;
  IF NOT FOUND THEN RETURN false; END IF;
  IF asked.requested_by_kind<>'person' THEN RETURN true; END IF;
  person=public.access_person(asked.requested_by);
  RETURN EXISTS(SELECT FROM public."user" u WHERE u.id=asked.requested_by AND NOT u.banned)
    AND coalesce((SELECT e.roles FROM public.action_send_grant g JOIN public.audit_event e ON e.id=g.audit_id
        WHERE g.send_id=send) <@ ARRAY(SELECT jsonb_array_elements_text(person->'roles')),false)
    AND NOT EXISTS(SELECT FROM jsonb_each(asked.requested_attributes) had(name,value),
      LATERAL (SELECT person->'attributes'->had.name AS value) today
      WHERE NOT CASE
        WHEN jsonb_typeof(had.value) IS DISTINCT FROM jsonb_typeof(today.value) THEN false
        WHEN jsonb_typeof(had.value)='number' THEN today.value::numeric>=had.value::numeric
        ELSE had.value <@ today.value END);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_held(uuid) FROM public;
--> statement-breakpoint
-- As before. One that goes on from an earlier send is given only to a sender that says
-- it knows of that: any other would run its handler from the start.
CREATE FUNCTION public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text,
  knows_continue boolean) returns public.action_send
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare pending public.action_send; authorized public.action_send_grant; observed timestamptz;
begin
  select * into pending from public.action_send where id=send and status='pending' for update;
  if not found or (pending.continues is not null and knows_continue is not true) then return null; end if;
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
  end if;
  if pending.waits>0 or pending.continues is not null then
    -- What the last run left is in no backup. Without it nobody knows what was done.
    if not exists(select from public.action_send_wait w where w.send_id=send) then
      update public.action_send set status='failed',reason='sender_failed',finished_at=observed where id=send;
      return null;
    end if;
  end if;
  -- The api gives each wake a grant, and this one has run out unused. It is asked again.
  if pending.waits>0 and authorized.expires_at <= observed then return null; end if;
  -- Before the grant is spent, so this run has surely done nothing. Where no earlier one may
  -- have, its part of a total no longer counts (action_total_used).
  if exists(select from public.paused p where p.name=pending.connection) then
    update public.action_send set status='failed',reason='paused',paused_name=pending.connection,finished_at=observed where id=send;
    return null;
  end if;
  -- The API decided with the roles the person had then; the assigned values are
  -- those the enqueue read right after. A send leaves only while they are not
  -- suspended and still hold all of them. A number is held while it is no lower.
  if not public.action_send_held(send) then
    update public.action_send set status='failed',reason='access_changed',finished_at=observed where id=send;
    return null;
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
REVOKE ALL ON FUNCTION public.action_send_take(uuid,text,text,text,text,boolean) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_take(uuid,text,text,text,text,boolean) TO sync_grant_consumer;
--> statement-breakpoint
-- What an older sender calls. It takes everything else as it did.
CREATE OR REPLACE FUNCTION public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text) returns public.action_send
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT public.action_send_take(send,connection_name,operation_name,digest,expected_operation_digest,false)
$$;
--> statement-breakpoint
-- As before, and it passes over what the asking sender would not be given, so that such a
-- send neither stands in the way of the others nor is asked about for nothing.
CREATE FUNCTION public.action_send_next(knows_continue boolean) RETURNS TABLE(id uuid,connection text,waits boolean)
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
        AND (s.continues IS NULL OR knows_continue)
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
      AND (s.continues IS NULL OR knows_continue)
    ORDER BY coalesce(s.wakes_at,s.requested_at),s.id LIMIT 1;
  RETURN QUERY SELECT ready.id,ready.connection,EXISTS(SELECT FROM public.action_send s
    WHERE s.status='pending' AND s.needs_release AND s.release_wanted_at>observed-interval '3 seconds'
      AND (s.continues IS NULL OR knows_continue)
      AND (ready.id IS NULL OR (coalesce(s.wakes_at,s.requested_at),s.id)<(coalesce(ready.wakes_at,ready.requested_at),ready.id)));
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_next(boolean) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_next(boolean) TO sync_grant_consumer;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.action_send_next() RETURNS TABLE(id uuid,connection text,waits boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT n.id,n.connection,n.waits FROM public.action_send_next(false) n
$$;
--> statement-breakpoint
-- As before, and what the send that a person continued left, for the first run after it. The
-- steps named are those of this send: the ones it was given with stand in its counts too.
CREATE OR REPLACE FUNCTION public.action_send_wake(send uuid)
RETURNS TABLE(state text,calls integer,ran_ms integer,wrote boolean,run jsonb,step_now integer,steps_named integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH given AS (
    DELETE FROM public.action_send_wait w USING public.action_send s
      WHERE w.send_id=send AND s.id=send AND s.status='sending' AND (s.waits>0 OR s.continues IS NOT NULL)
      RETURNING w.state,w.calls,w.ran_ms,s.wrote,s.step_now,s.step_counts,s.continues
  )
  SELECT g.state,g.calls,g.ran_ms,g.wrote,
      (SELECT r.run FROM public.action_send_result r WHERE r.send_id=send),g.step_now,
      (SELECT coalesce(sum(each),0)::integer FROM unnest(g.step_counts) each)
        -coalesce((SELECT sum(each)::integer-(p.step_now IS NOT NULL)::integer
          FROM public.action_send p,unnest(p.step_counts) each WHERE p.id=g.continues GROUP BY p.id),0)
    FROM given g
$$;
--> statement-breakpoint
-- As before. A send that goes on from another is on no step before its handler names one,
-- and the last that finished is then still that of the send before. The sender holds each run to
-- 1,000 of them, so a chain names no more than that for each of its sends.
CREATE OR REPLACE FUNCTION public.action_send_step(send uuid,step integer) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.action_send SET step_counts[step]=step_counts[step]+1,step_before=coalesce(step_now,step_before),step_now=step
    WHERE id=send AND status='sending' AND step BETWEEN 1 AND cardinality(step_names)
      AND (SELECT sum(each) FROM unnest(step_counts) each)<1000*(continued+1)
    RETURNING true
$$;
--> statement-breakpoint
-- Whether there is something to go on from, by the record of every call of the chain. Each got
-- an answer that says how it stands: a 2xx, with no refusal in it where it writes, or a 4xx
-- other than 408. And a call that writes went through, or starting again would be the same. The
-- sender judges the same (handlers/host.py), and this holds it to it.
CREATE FUNCTION public.action_send_goes_on(ran jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT coalesce(bool_and((c.done OR (c.status>=400 AND c.status<500 AND c.status<>408)) IS TRUE)
      AND bool_or((c.done AND c.write) IS TRUE),false)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(ran->'calls')='array' THEN ran->'calls' ELSE '[]' END) AS made(call),
      LATERAL (SELECT CASE WHEN jsonb_typeof(call->'status')='number' THEN (call->>'status')::numeric END,
        call->'write' IS DISTINCT FROM 'false') AS said(status,write),
      LATERAL (SELECT said.status,said.write,said.status>=200 AND said.status<300 AND NOT (said.write
        AND (coalesce(call->'refused','false')<>'false' OR coalesce(call->'unclear','false')<>'false'))) AS c(status,write,done)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_goes_on(jsonb) FROM public;
--> statement-breakpoint
-- A handler stopped where it can go on. What it kept, and the values of the row it was given,
-- stay for 24 hours, so that the person may continue. False where the send ends and nobody
-- may: its calls do not bear it out, a chain is continued five times at most, and only by a
-- person. What was kept is never read as jsonb: a value that it cannot hold would be an error
-- that names it, in the server's log.
CREATE FUNCTION public.action_send_finish_kept(send uuid,kept_state text,may_have_written boolean,ran jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE held public.action_send; row_columns jsonb;
BEGIN
  IF (kept_state IS JSON OBJECT AND octet_length(kept_state)<=8192 AND kept_state !~ '^\s*\{\s*\}\s*$'
      AND may_have_written IS NOT NULL AND jsonb_typeof(ran)='object') IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='action_send_wait_state_check';
  END IF;
  SELECT r.columns INTO row_columns FROM public.action_send_row r WHERE r.send_id=send;
  -- As any other end, which drops both. It raises where this sender does not hold the send.
  PERFORM public.action_send_finish(send,'failed','destination_refused',NULL,ran);
  UPDATE public.action_send s SET wrote=s.wrote OR may_have_written,
      continue_until=CASE WHEN s.continued<5 AND s.requested_by_kind='person' AND public.action_send_goes_on(ran) THEN s.finished_at+interval '24 hours' END
    WHERE s.id=send RETURNING * INTO held;
  IF held.continue_until IS NULL THEN RETURN false; END IF;
  INSERT INTO public.action_send_wait(send_id,state,calls,ran_ms) VALUES(send,kept_state,0,0);
  IF row_columns IS NOT NULL THEN
    INSERT INTO public.action_send_row(send_id,columns) VALUES(send,row_columns);
  END IF;
  RETURN true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_finish_kept(uuid,text,boolean,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_finish_kept(uuid,text,boolean,jsonb) TO sync_grant_consumer;
--> statement-breakpoint
-- Why this caller may not continue a send, in one word, or null where they may. Whether
-- the action is the same one is the api's to say, and is held again below.
CREATE FUNCTION public.action_send_continue_problem(earlier uuid,caller_id text,caller_kind text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE held public.action_send; ran jsonb;
BEGIN
  SELECT * INTO held FROM public.action_send s
    WHERE s.id=earlier AND s.requested_by=caller_id AND s.requested_by_kind=caller_kind;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  IF EXISTS(SELECT FROM public.action_send c WHERE c.continues=earlier) THEN RETURN 'again'; END IF;
  IF held.continue_until IS NULL THEN
    RETURN CASE WHEN held.status IS DISTINCT FROM 'failed' THEN 'nothing'
      WHEN held.reason='sender_failed' THEN 'untold'
      WHEN held.reason='destination_refused' AND held.continued>=5 THEN 'often'
      ELSE 'nothing' END;
  END IF;
  IF held.continue_until<=clock_timestamp() THEN RETURN 'late'; END IF;
  SELECT r.run INTO ran FROM public.action_send_result r WHERE r.send_id=earlier;
  -- Neither is in a backup.
  IF ran IS NULL OR NOT EXISTS(SELECT FROM public.action_send_wait w WHERE w.send_id=earlier) THEN
    RETURN 'nothing';
  END IF;
  IF NOT public.action_send_goes_on(ran) THEN RETURN 'untold'; END IF;
  IF NOT public.action_send_held(earlier) THEN RETURN 'access'; END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_continue_problem(uuid,text,text) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_continue_problem(uuid,text,text) TO api_rw;
--> statement-breakpoint
-- Makes a send that this transaction queued go on from an earlier one. Its grant is written as
-- it is queued and by nothing else before it is taken, so the grant's own transaction says it.
-- What that one kept moves to it, so it is given once, whatever becomes of the new send. The
-- two are held to be the same action, row and values here, and not on the api's word.
CREATE FUNCTION public.action_send_continue(send uuid,earlier uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE fresh public.action_send; held public.action_send; problem text; counts integer[];
BEGIN
  SELECT * INTO held FROM public.action_send s WHERE s.id=earlier FOR UPDATE;
  SELECT * INTO fresh FROM public.action_send s WHERE s.id=send FOR UPDATE;
  -- The same press again. One that queued another send names that one, and changes nothing.
  IF fresh.continues=earlier THEN RETURN; END IF;
  IF fresh.id IS NULL OR fresh.continues IS NOT NULL OR fresh.status<>'pending'
    OR NOT EXISTS(SELECT FROM public.action_send_grant g
      WHERE g.send_id=send AND g.xmin=pg_current_xact_id()::xid) THEN
    RAISE check_violation USING CONSTRAINT='action_send_press_used';
  END IF;
  problem=public.action_send_continue_problem(earlier,fresh.requested_by,fresh.requested_by_kind);
  IF problem IS NULL AND (held.action,held.connection,held.operation,held.operation_digest,held.action_entity,held.entity_key,
      held.fields,held.decided_units,held.step_names) IS DISTINCT FROM (fresh.action,fresh.connection,fresh.operation,
      fresh.operation_digest,fresh.action_entity,fresh.entity_key,fresh.fields,fresh.decided_units,fresh.step_names) THEN
    problem='changed';
  END IF;
  IF problem IS NOT NULL THEN
    RAISE check_violation USING CONSTRAINT='action_send_continue_'||problem;
  END IF;
  -- The step it stopped in did not finish, and is counted when the handler names it again.
  counts=held.step_counts;
  IF held.step_now IS NOT NULL THEN counts[held.step_now]=counts[held.step_now]-1; END IF;
  UPDATE public.action_send s SET continues=earlier,chain_id=coalesce(held.chain_id,held.id),continued=held.continued+1,
      wrote=held.wrote,step_counts=counts,step_before=held.step_before
    WHERE s.id=send;
  UPDATE public.action_send_wait w SET send_id=send WHERE w.send_id=earlier;
  -- Its calls, so that what was done is said of the whole job. No word of its handler.
  INSERT INTO public.action_send_result(send_id,run)
    SELECT send,jsonb_build_object('status','waiting','cause',NULL,'message',NULL,'error',NULL,'calls',r.run->'calls')
      FROM public.action_send_result r WHERE r.send_id=earlier;
  DELETE FROM public.action_send_row r WHERE r.send_id=earlier;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_continue(uuid,uuid) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_continue(uuid,uuid) TO api_rw;
--> statement-breakpoint
-- What the first send gave of its row, for the person who confirmed those values, to say
-- which of them changed. The api shows none that the person may not read now.
CREATE FUNCTION public.action_send_continue_row(earlier uuid,caller_id text,caller_kind text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT r.columns FROM public.action_send_row r JOIN public.action_send s ON s.id=r.send_id
    WHERE s.id=earlier AND s.requested_by=caller_id AND s.requested_by_kind=caller_kind
      AND s.continue_until>clock_timestamp()
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_continue_row(uuid,text,text) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_continue_row(uuid,text,text) TO api_rw;
--> statement-breakpoint
-- Deletes what was kept to continue with once its 24 hours are over or the deployed action,
-- its handler or a connection is another one. A change back later brings nothing back. The
-- api asks this beside delivery_reconcile, so it needs no sender.
CREATE FUNCTION public.action_send_continue_over(expected_project text,expected_digest text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE deployed public.delivery_configuration; observed timestamptz=clock_timestamp(); gone integer;
BEGIN
  SELECT * INTO deployed FROM public.delivery_configuration c
    WHERE c.singleton AND c.project_name=expected_project AND c.digest=expected_digest FOR SHARE;
  IF FOUND THEN
    UPDATE public.action_send s SET continue_until=NULL
      WHERE s.continue_until>observed AND NOT EXISTS(SELECT FROM public.action_send c WHERE c.continues=s.id)
        AND (s.action||'/'||s.connection||'/'||s.operation||'/'||s.operation_digest)=ANY(deployed.action_bindings) IS NOT TRUE;
  END IF;
  DELETE FROM public.action_send_row r USING public.action_send s
    WHERE s.id=r.send_id AND s.status='failed' AND (s.continue_until>observed) IS NOT TRUE;
  DELETE FROM public.action_send_wait w USING public.action_send s
    WHERE s.id=w.send_id AND s.status='failed' AND (s.continue_until>observed) IS NOT TRUE;
  GET DIAGNOSTICS gone=ROW_COUNT;
  RETURN gone;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_continue_over(text,text) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_continue_over(text,text) TO api_rw;
--> statement-breakpoint
-- As before, and an amount counts with the last send of its chain, from that one's time. The
-- send before stops counting only once the new one stands, which holds the same amount.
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
      AND (s.status='failed' AND s.reason IS DISTINCT FROM 'sender_failed' AND NOT s.wrote) IS NOT TRUE
      AND NOT EXISTS(SELECT FROM public.action_send c WHERE c.continues=t.send_id));
END $$;
--> statement-breakpoint
-- What a send that is about to be continued counts for now in each total that is asked, in
-- that unit. The api takes it from what the new press finds there, itself included: the new
-- one holds the same amount in its place. `asked` is that of action_total_reserve, and this
-- is read after it, so an amount that leaves the window in between is only taken off less.
CREATE FUNCTION public.action_total_carried(earlier uuid,asked jsonb) RETURNS TABLE(total text,unit text,amount numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT a.name,a.unit,coalesce((SELECT sum(t.amount) FROM public.action_total t JOIN public.action_send s ON s.id=t.send_id
      WHERE t.send_id=earlier AND t.total=a.name AND t.unit=a.unit AND t.settled_at IS NOT NULL
        AND t.reserved_at>clock_timestamp()-make_interval(secs=>a.seconds)
        AND (s.status='failed' AND s.reason IS DISTINCT FROM 'sender_failed' AND NOT s.wrote) IS NOT TRUE
        AND NOT EXISTS(SELECT FROM public.action_send c WHERE c.continues=earlier)),0)
    FROM jsonb_to_recordset(asked) AS a(name text,unit text,seconds integer)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_total_carried(uuid,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_total_carried(uuid,jsonb) TO api_rw;
--> statement-breakpoint
GRANT SELECT(continues,chain_id,continued,continue_until) ON public.action_send TO api_rw;
