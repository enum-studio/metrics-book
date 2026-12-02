ALTER TABLE "notification_setting" DROP CONSTRAINT "notification_setting_rule_channels";
--> statement-breakpoint
ALTER TABLE "notification_setting" DROP COLUMN "rule_channels";
--> statement-breakpoint
ALTER TABLE "notification" DROP COLUMN "inbox_visible";
--> statement-breakpoint
create or replace function public.notification_queue(target uuid, enabled text[]) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare setting public.notification_setting; due timestamptz; observed timestamptz=clock_timestamp(); recipient text;
begin
  if target is null then return null; end if;
  select recipient_user_id into strict recipient from public.notification where id=target;
  select * into setting from public.notification_setting where user_id=recipient;
  if not found then
    setting.channels=array['inbox']; setting.timezone='UTC'; setting.digest='off'; setting.digest_hour=8;
  end if;
  due=public.notification_due(setting,observed);
  insert into public.notification_delivery(notification_id,channel,status,reason,due_at,batch_key,attempted_at)
    select target,channel,case when channel='inbox' then 'done' else 'pending' end,
      case when channel='inbox' then 'ok' end,case when channel='inbox' then observed else due end,
      case when setting.digest='daily' then (due at time zone setting.timezone)::date::text else target::text end,
      case when channel='inbox' then observed end
    from (select distinct unnest(setting.channels) as channel) c
    where channel='inbox' or channel=any(enabled) on conflict do nothing;
  perform pg_notify('notification_delivery','');
  return target;
end $$;
--> statement-breakpoint
create or replace function public.notification_settings_reschedule() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare due timestamptz=public.notification_due(new,clock_timestamp());
begin
  update public.notification_delivery d set
    status=case when d.channel=any(new.channels) then 'pending' else 'failed' end,
    reason=case when d.channel=any(new.channels) then null else 'channel_disabled' end,
    due_at=due,
    batch_key=case when new.digest='daily' then (due at time zone new.timezone)::date::text else d.notification_id::text end
    from public.notification n where n.id=d.notification_id and n.recipient_user_id=new.user_id and d.status='pending';
  return new;
end $$;
--> statement-breakpoint
create or replace function public.notification_read(recipient text,target uuid,request uuid,channel text,principal_roles text[]) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  update public.notification set read_at=coalesce(read_at,clock_timestamp()) where recipient_user_id=recipient and ((target is null and read_at is null) or id=target);
  if not found and target is not null then return false; end if;
  insert into public.audit_event(principal_kind,principal_id,roles,via,request_id,action,resource_kind,resource_id,decision,status)
    values('person',recipient,principal_roles,channel,request,case when target is null then 'read_all' else 'read' end,
      case when target is null then 'notifications' else 'notification' end,coalesce(target::text,recipient),'allow','ok');
  return true;
end $$;
--> statement-breakpoint
create or replace function public.notification_delivery_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare first_delivery public.notification_delivery; recipient text; handle uuid=gen_random_uuid(); claimed bigint;
  observed timestamptz=clock_timestamp(); setting public.notification_setting;
begin
  -- The dispatcher serializes this lane; a transaction lock also prevents two consumers.
  if not pg_try_advisory_xact_lock(hashtextextended('notification_delivery',0)) then return null; end if;
  update public.notification_delivery set status='failed',reason='sender_failed',review_pending=false,allowed_ids=null
    where status='sending' and attempted_at<observed-interval '1 minute';
  update public.notification_delivery d set status='failed',reason='channel_disabled'
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and s.user_id=n.recipient_user_id and d.status='pending' and not d.channel=any(s.channels);
  update public.notification_delivery d set status='failed',reason='recipient_unavailable'
    from public.notification n join public."user" u on u.id=n.recipient_user_id
    where d.notification_id=n.id and d.status='pending' and u.banned;
  -- A delayed scan must respect quiet hours at send time, not just enqueue time.
  update public.notification_delivery d set due_at=public.notification_due(
    row(s.user_id,s.channels,s.timezone,s.quiet_start,s.quiet_end,'off',s.digest_hour)::public.notification_setting,observed)
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and n.recipient_user_id=s.user_id and d.status='pending'
      and d.due_at<=observed and s.quiet_start is not null;
  -- A daily attempt consumes today's slot even if the sender fails or crashes.
  -- Historical batch keys are scheduling dates, not separate recovery messages.
  with attempted_today as materialized (
    select distinct n.recipient_user_id, d.channel
    from public.notification_delivery d
      join public.notification n on n.id=d.notification_id
      join public.notification_setting s on s.user_id=n.recipient_user_id
    where s.digest='daily' and d.attempted_at is not null
      and d.batch_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      and (d.attempted_at at time zone s.timezone)::date=(observed at time zone s.timezone)::date
  )
  update public.notification_delivery d set due_at=public.notification_due(s,
    ((date_trunc('day',observed at time zone s.timezone)+interval '1 day')
      at time zone s.timezone)-interval '1 microsecond')
    from public.notification n join public.notification_setting s on s.user_id=n.recipient_user_id
      join attempted_today a on a.recipient_user_id=s.user_id
    where d.notification_id=n.id and d.channel=a.channel and d.status='pending' and d.due_at<=observed;
  select d.* into first_delivery from public.notification_delivery d where d.status='pending' and d.due_at<=observed
    order by d.due_at,d.notification_id for update skip locked limit 1;
  if not found then return null; end if;
  select n.recipient_user_id into recipient from public.notification n join public."user" u on u.id=n.recipient_user_id
    where n.id=first_delivery.notification_id and not u.banned;
  if recipient is null then
    update public.notification_delivery set status='failed',reason='recipient_unavailable' where notification_id=first_delivery.notification_id and channel=first_delivery.channel;
    return null;
  end if;
  select * into setting from public.notification_setting where user_id=recipient;
  update public.notification_delivery d set status='sending',attempted_at=observed,batch_id=handle,
    review_pending=(d.notification_id=first_delivery.notification_id),
    access_revision=case when d.notification_id=first_delivery.notification_id then
      (select revision from public.access_state where id) end,
    batch_key=case when setting.digest='daily' then (observed at time zone setting.timezone)::date::text else d.batch_key end
    from public.notification n where d.notification_id=n.id and d.status='pending' and d.channel=first_delivery.channel
      and (setting.digest='daily' or d.batch_key=first_delivery.batch_key) and n.recipient_user_id=recipient and d.due_at<=observed;
  get diagnostics claimed=row_count;
  return jsonb_build_object('batch_id',handle,'count',claimed);
end $$;
--> statement-breakpoint
create or replace function public.notification_delivery_release(handle uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare anchor public.notification_delivery; address text; items jsonb; current_revision bigint; observed timestamptz=clock_timestamp();
begin
  select revision into current_revision from public.access_state where id for share;
  select * into anchor from public.notification_delivery
    where batch_id=handle and status='sending' and allowed_ids is not null
      and attempted_at>observed-interval '10 seconds' for update;
  if not found then return null; end if;
  update public.notification_delivery set allowed_ids=null
    where notification_id=anchor.notification_id and channel=anchor.channel;
  select u.email into address from public.notification n join public."user" u on n.recipient_user_id=u.id
    join public.notification_setting s on s.user_id=u.id where n.id=anchor.notification_id and not u.banned
    and anchor.channel=any(s.channels) and public.notification_due(
      row(s.user_id,s.channels,s.timezone,s.quiet_start,s.quiet_end,'off',s.digest_hour)::public.notification_setting,observed)=observed;
  if not found then return null; end if;
  select jsonb_agg(
    case when n.catalog_sync_id=published_catalog.id and anchor.access_revision=current_revision and not n.withheld and n.id=any(anchor.allowed_ids)
      and exists (
        select from public.catalog_node m
        join public.catalog_node ds on ds.id='dataset:'||m.dataset and ds.kind='dataset'
        where m.id='metric:'||n.metric and m.kind='metric' and ds.attrs->>'semantic_source_digest'=n.semantic_source_digest
          and not exists (
            select from unnest(array_prepend(m.dataset,m.datasets)) dep(name)
            left join public.catalog_node p on p.id='dataset:'||dep.name and p.kind='dataset'
            where p.attrs->'row_scoped' is distinct from 'false'::jsonb
          )
      )
      and octet_length(n.rule)+octet_length(n.metric)+octet_length(n.link)+octet_length(n."group"::text)
        +coalesce(octet_length(n.value::text),0)+coalesce(octet_length(n.change::text),0)<=2000
    then jsonb_build_object('rule',n.rule,'severity',n.severity,'metric',n.metric,'period',n.period,
      'group',n."group",'value',n.value::text,'change',n.change::text,'withheld',false,'link',n.link)
    else jsonb_build_object('withheld',true,'link',case when octet_length(n.link)<=512 then n.link else '/inbox' end)
    end order by n.id) into items
    from (select notification_id from public.notification_delivery
      where batch_id=handle and status='sending' order by notification_id limit 16) d
    join public.notification n on n.id=d.notification_id
    left join (
      select id from public.catalog_sync where status='passed' order by started_at desc,id desc limit 1
    ) published_catalog on true;
  return jsonb_build_object('email',address,'channel',anchor.channel,'items',items);
end $$;
