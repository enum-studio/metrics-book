-- Reverses 0171. The older sender would run a continued send from its start, so none that is
-- under way goes on: each ends here, as one nobody can tell of where a call may have changed
-- something. What was kept to continue with goes. What a send came to stays, and where a chain
-- holds one amount of a total twice from here on, a limit is only reached sooner.
lock table public.action_send in access exclusive mode;
--> statement-breakpoint
update public.action_send set status='failed',finished_at=clock_timestamp(),
    reason=case when status='sending' or wrote then 'sender_failed' else 'connection_changed' end
  where continues is not null and status in ('waiting','pending','sending');
--> statement-breakpoint
delete from public.action_send_wait w using public.action_send s where s.id=w.send_id and s.status='failed';
--> statement-breakpoint
delete from public.action_send_row r using public.action_send s where s.id=r.send_id and s.status='failed';
--> statement-breakpoint
update public.action_send set step_before=null where step_now is null and step_before is not null;
--> statement-breakpoint
drop function public.action_send_take(uuid,text,text,text,text,boolean);
--> statement-breakpoint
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
drop function public.action_send_next(boolean);
--> statement-breakpoint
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
CREATE OR REPLACE FUNCTION public.action_send_wake(send uuid)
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
CREATE OR REPLACE FUNCTION public.action_send_step(send uuid,step integer) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.action_send SET step_counts[step]=step_counts[step]+1,step_before=step_now,step_now=step
    WHERE id=send AND status='sending' AND step BETWEEN 1 AND cardinality(step_names)
      AND (SELECT sum(each) FROM unnest(step_counts) each)<1000
    RETURNING true
$$;
--> statement-breakpoint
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
drop function public.action_total_carried(uuid,jsonb);
--> statement-breakpoint
drop function public.action_send_continue_over(text,text);
--> statement-breakpoint
drop function public.action_send_continue_row(uuid,text,text);
--> statement-breakpoint
drop function public.action_send_continue(uuid,uuid);
--> statement-breakpoint
drop function public.action_send_continue_problem(uuid,text,text);
--> statement-breakpoint
drop function public.action_send_finish_kept(uuid,text,boolean,jsonb);
--> statement-breakpoint
drop function public.action_send_goes_on(jsonb);
--> statement-breakpoint
drop function public.action_send_held(uuid);
--> statement-breakpoint
alter table public.action_send drop constraint action_send_continue_until_check;
--> statement-breakpoint
alter table public.action_send drop constraint action_send_continues_check;
--> statement-breakpoint
alter table public.action_send drop constraint action_send_steps_check;
--> statement-breakpoint
alter table public.action_send drop constraint action_send_continues_fk;
--> statement-breakpoint
alter table public.action_send drop constraint action_send_chain_id_fk;
--> statement-breakpoint
drop index public.action_send_continues_idx;
--> statement-breakpoint
drop index public.action_send_continue_until_idx;
--> statement-breakpoint
alter table public.action_send drop column continue_until;
--> statement-breakpoint
alter table public.action_send drop column continued;
--> statement-breakpoint
alter table public.action_send drop column chain_id;
--> statement-breakpoint
alter table public.action_send drop column continues;
--> statement-breakpoint
-- A chain counts further than one send. The older check allows 1,000 of each step.
update public.action_send set step_counts=(select array_agg(least(count,1000) order by place)
    from unnest(step_counts) with ordinality as had(count,place)) where 1000 < any(step_counts);
--> statement-breakpoint
alter table public.action_send add constraint action_send_steps_check CHECK (("action_send"."step_names" is null and "action_send"."step_counts" is null and "action_send"."step_now" is null and "action_send"."step_before" is null) or ("action_send"."step_names" is not null and "action_send"."step_counts" is not null and cardinality("action_send"."step_names") between 1 and 20 and array_position("action_send"."step_names", null) is null and array_position("action_send"."step_names", '') is null and length(array_to_string("action_send"."step_names", '')) <= 1200 and cardinality("action_send"."step_counts") = cardinality("action_send"."step_names") and array_position("action_send"."step_counts", null) is null and 0 <= all("action_send"."step_counts") and 1000 >= all("action_send"."step_counts") and ("action_send"."step_now" is null or ("action_send"."step_now" >= 1 and "action_send"."step_now" <= cardinality("action_send"."step_names"))) and ("action_send"."step_before" is null or ("action_send"."step_now" is not null and "action_send"."step_before" >= 1 and "action_send"."step_before" <= cardinality("action_send"."step_names")))));
