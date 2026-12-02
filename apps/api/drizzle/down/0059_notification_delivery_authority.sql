drop function public.notification_delivery_finish(uuid,text);
drop function public.notification_delivery_release(uuid);
drop function public.notification_delivery_approve(uuid,uuid[]);
create function public.notification_delivery_finish(identifiers uuid[],channel_name text,result text) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  update public.notification_delivery set status=case when result='ok' then 'done' else 'failed' end,reason=result
    where notification_id=any(identifiers) and channel=channel_name and status='sending';
end $$;
revoke all on function public.notification_delivery_finish(uuid[],text,text) from public;
grant execute on function public.notification_delivery_finish(uuid[],text,text) to sync_grant_consumer;
create or replace function public.notification_delivery_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare first_delivery public.notification_delivery; recipient text; address text; items jsonb; identifiers uuid[];
  observed timestamptz=clock_timestamp(); setting public.notification_setting;
begin
  -- The dispatcher serializes this lane; a transaction lock also prevents two consumers.
  if not pg_try_advisory_xact_lock(hashtextextended('notification_delivery',0)) then return null; end if;
  update public.notification_delivery set status='failed',reason='sender_failed'
    where status='sending' and attempted_at<observed-interval '1 minute';
  update public.notification_delivery d set status='failed',reason='channel_disabled'
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and s.user_id=n.recipient_user_id and d.status='pending' and not d.channel=any(s.channels);
  -- A delayed scan must respect quiet hours at send time, not just enqueue time.
  update public.notification_delivery d set due_at=public.notification_due(
    row(s.user_id,s.channels,s.timezone,s.quiet_start,s.quiet_end,'off',s.digest_hour)::public.notification_setting,observed)
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and n.recipient_user_id=s.user_id and d.status='pending'
      and d.due_at<=observed and s.quiet_start is not null;
  -- A daily attempt consumes today's slot even if the sender fails or crashes.
  -- Historical batch keys are scheduling dates, not separate recovery messages.
  update public.notification_delivery d set due_at=public.notification_due(s,
    ((date_trunc('day',observed at time zone s.timezone)+interval '1 day')
      at time zone s.timezone)-interval '1 microsecond')
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and n.recipient_user_id=s.user_id
      and d.status='pending' and d.due_at<=observed and s.digest='daily'
      and exists (
        select from public.notification_delivery attempted
          join public.notification prior on prior.id=attempted.notification_id
        where prior.recipient_user_id=s.user_id and attempted.channel=d.channel
          and attempted.batch_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          and (attempted.attempted_at at time zone s.timezone)::date
            =(observed at time zone s.timezone)::date
      );
  select d.* into first_delivery from public.notification_delivery d where d.status='pending' and d.due_at<=observed
    order by d.due_at,d.notification_id for update skip locked limit 1;
  if not found then return null; end if;
  select n.recipient_user_id,u.email into recipient,address from public.notification n join public."user" u on u.id=n.recipient_user_id
    where n.id=first_delivery.notification_id and not u.banned;
  if recipient is null then
    update public.notification_delivery set status='failed',reason='recipient_unavailable' where notification_id=first_delivery.notification_id and channel=first_delivery.channel;
    return null;
  end if;
  select * into setting from public.notification_setting where user_id=recipient;
  select array_agg(d.notification_id),jsonb_agg(jsonb_build_object('rule',n.rule,'severity',n.severity,'metric',n.metric,'period',n.period,'group',n."group",'value',n.value::text,'change',n.change::text,'withheld',n.withheld,'link',n.link) order by n.created_at,n.id)
    into identifiers,items from public.notification_delivery d join public.notification n on n.id=d.notification_id
    where d.status='pending' and d.channel=first_delivery.channel and (setting.digest='daily' or d.batch_key=first_delivery.batch_key)
      and n.recipient_user_id=recipient and d.due_at<=observed;
  update public.notification_delivery set status='sending',attempted_at=observed,
    batch_key=case when setting.digest='daily' then (observed at time zone setting.timezone)::date::text else batch_key end
    where notification_id=any(identifiers) and channel=first_delivery.channel;
  return jsonb_build_object('ids',identifiers,'channel',first_delivery.channel,'email',address,'items',items);
end $$;
revoke all on function public.notification_delivery_take() from public;
grant execute on function public.notification_delivery_take() to sync_grant_consumer;
alter table public.notification_delivery drop column access_revision, drop column allowed_ids, drop column review_pending, drop column batch_id;
