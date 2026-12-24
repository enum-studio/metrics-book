drop function public.action_send_finish(uuid,text,text,jsonb,jsonb);
--> statement-breakpoint
drop function public.action_send_finish(uuid,text,text,jsonb);
--> statement-breakpoint
drop function public.action_send_result_read(uuid,text,text);
--> statement-breakpoint
drop function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer);
--> statement-breakpoint
drop function public.action_send_pressed(text,text,uuid,text,text,jsonb);
--> statement-breakpoint
grant execute on function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text) to api_rw;
--> statement-breakpoint
drop function public.action_send_scope(uuid,text,text,boolean);
--> statement-breakpoint
CREATE FUNCTION public.action_send_scope(send uuid,caller_id text,caller_kind text,caller_is_admin boolean)
RETURNS TABLE(action text,connection text,operation text,operation_digest text,action_entity text,entity_key text,key_dimension text,required_datasets text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.action,s.connection,s.operation,s.operation_digest,s.action_entity,s.entity_key,s.key_dimension,s.required_datasets
    FROM public.action_send s
    WHERE s.id=send AND s.action_entity IS NOT NULL
      AND ((s.requested_by=caller_id AND s.requested_by_kind=caller_kind) OR caller_is_admin)
$$;
REVOKE ALL ON FUNCTION public.action_send_scope(uuid,text,text,boolean) FROM public;
GRANT EXECUTE ON FUNCTION public.action_send_scope(uuid,text,text,boolean) TO api_rw;
--> statement-breakpoint
create or replace function public.delivery_reconcile(expected_project text, expected_digest text) returns integer
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare deployed public.delivery_configuration; observed timestamptz; affected integer; total integer; messages integer; expired integer;
  ended record; channels integer=0; past integer;
begin
  select * into deployed from public.delivery_configuration
    where singleton and project_name=expected_project and digest=expected_digest for share;
  if not found then return 0; end if;
  observed=clock_timestamp();
  -- Lock the same row as take before deciding. Fresh in-flight work retains
  -- its consumed grant and can finish; terminal rows never become pending.
  with candidates as materialized (
    select s.id,case when s.status='sending' then 'sender_failed'
      when not (s.action||'/'||s.connection||'/'||s.operation||'/'||s.operation_digest)=any(deployed.action_bindings)
        then 'connection_changed' else 'grant_expired' end as reason
    from public.action_send s
    where (s.status='sending' and s.started_at<observed-interval '1 minute')
      or (s.status='pending' and (
        not (s.action||'/'||s.connection||'/'||s.operation||'/'||s.operation_digest)=any(deployed.action_bindings)
        or exists(select from public.action_send_grant g where g.send_id=s.id and g.expires_at<=observed)))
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
create or replace function public.action_send_recover() returns void
language sql security definer set search_path=pg_catalog,pg_temp as $$
  update public.action_send set status='failed',reason='sender_failed',finished_at=clock_timestamp()
    where status='sending' and started_at<clock_timestamp()-interval '1 minute'
$$;
--> statement-breakpoint
drop table public.action_send_result;
--> statement-breakpoint
-- A send that starts from no row has no place in the earlier table, and the
-- reasons it did not know take the nearest it did.
delete from public.action_send_grant where send_id in (select id from public.action_send where entity_key is null);
--> statement-breakpoint
delete from public.action_send where entity_key is null;
--> statement-breakpoint
update public.action_send set reason=case reason when 'answer_refused' then 'destination_refused'
  when 'token_refused' then 'destination_refused' when 'token_changes' then 'request_refused' else 'sender_failed' end
  where reason in ('answer_refused','token_refused','token_changes','handler_failed');
--> statement-breakpoint
drop view public.action_send_pending;
--> statement-breakpoint
drop index public.action_send_press_idx;
--> statement-breakpoint
alter table public.action_send drop constraint action_send_run_seconds_check, drop column run_seconds, drop column press_id;
--> statement-breakpoint
alter table public.action_send drop constraint action_send_scope_check;
--> statement-breakpoint
alter table public.action_send add constraint action_send_scope_check CHECK (("action_send"."action_entity" is null and "action_send"."key_dimension" is null and "action_send"."required_datasets" is null) or ("action_send"."action_entity" is not null and length("action_send"."action_entity") > 0 and ("action_send"."key_dimension" is null or length("action_send"."key_dimension") > 0) and "action_send"."required_datasets" is not null and cardinality("action_send"."required_datasets") > 0 and array_position("action_send"."required_datasets", null) is null and array_position("action_send"."required_datasets", '') is null));
--> statement-breakpoint
alter table public.action_send alter column entity_key set not null;
--> statement-breakpoint
alter table public.action_send drop constraint action_send_body_check;
--> statement-breakpoint
alter table public.action_send add constraint action_send_body_check CHECK (length("action_send"."entity_key") >= 1 and length("action_send"."entity_key") <= 1024 and jsonb_typeof("action_send"."fields") = 'object' and octet_length(jsonb_build_object('action', "action_send"."action", 'entity_key', "action_send"."entity_key", 'fields', "action_send"."fields")::text) <= 32768);
--> statement-breakpoint
alter table public.action_send drop constraint action_send_reason_check;
--> statement-breakpoint
alter table public.action_send add constraint action_send_reason_check check (reason is null or reason in ('grant_expired','access_changed','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed'));
--> statement-breakpoint
create view public.action_send_pending with (security_barrier=true) as
  select id,action,connection,operation,entity_key,fields,requested_by,requested_by_kind,status,reason,
    requested_at,started_at,finished_at,body_digest,operation_digest,
    jsonb_build_object('action',action,'entity_key',entity_key,'fields',fields)::text as body
  from public.action_send where status='pending';
--> statement-breakpoint
revoke all on public.action_send_pending from public;
--> statement-breakpoint
grant select on public.action_send_pending to sync_grant_consumer;
