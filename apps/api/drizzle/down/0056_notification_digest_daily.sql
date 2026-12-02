create or replace function public.notification_delivery_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare first_delivery public.notification_delivery; recipient text; address text; items jsonb; identifiers uuid[];
begin
  -- The dispatcher serializes this lane; a transaction lock also prevents two consumers.
  if not pg_try_advisory_xact_lock(hashtextextended('notification_delivery',0)) then return null; end if;
  update public.notification_delivery set status='failed',reason='sender_failed'
    where status='sending' and attempted_at<clock_timestamp()-interval '1 minute';
  update public.notification_delivery d set status='failed',reason='channel_disabled'
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and s.user_id=n.recipient_user_id and d.status='pending' and not d.channel=any(s.channels);
  -- A delayed scan must respect quiet hours at send time, not just enqueue time.
  update public.notification_delivery d set due_at=public.notification_due(
    row(s.user_id,s.channels,s.timezone,s.quiet_start,s.quiet_end,'off',s.digest_hour)::public.notification_setting,clock_timestamp())
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and n.recipient_user_id=s.user_id and d.status='pending'
      and d.due_at<=clock_timestamp() and s.quiet_start is not null;
  select d.* into first_delivery from public.notification_delivery d where d.status='pending' and d.due_at<=clock_timestamp()
    order by d.due_at,d.notification_id for update skip locked limit 1;
  if not found then return null; end if;
  select n.recipient_user_id,u.email into recipient,address from public.notification n join public."user" u on u.id=n.recipient_user_id
    where n.id=first_delivery.notification_id and not u.banned;
  if recipient is null then
    update public.notification_delivery set status='failed',reason='recipient_unavailable' where notification_id=first_delivery.notification_id and channel=first_delivery.channel;
    return null;
  end if;
  select array_agg(d.notification_id),jsonb_agg(jsonb_build_object('rule',n.rule,'severity',n.severity,'metric',n.metric,'period',n.period,'group',n."group",'value',n.value::text,'change',n.change::text,'withheld',n.withheld,'link',n.link) order by n.created_at,n.id)
    into identifiers,items from public.notification_delivery d join public.notification n on n.id=d.notification_id
    where d.status='pending' and d.channel=first_delivery.channel and d.batch_key=first_delivery.batch_key
      and n.recipient_user_id=recipient and d.due_at<=clock_timestamp();
  update public.notification_delivery set status='sending',attempted_at=clock_timestamp()
    where notification_id=any(identifiers) and channel=first_delivery.channel;
  return jsonb_build_object('ids',identifiers,'channel',first_delivery.channel,'email',address,'items',items);
end $$;
revoke all on function public.notification_delivery_take() from public;
grant execute on function public.notification_delivery_take() to sync_grant_consumer;
