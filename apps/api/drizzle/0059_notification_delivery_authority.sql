ALTER TABLE "notification_delivery" ADD COLUMN "batch_id" uuid;
--> statement-breakpoint
ALTER TABLE "notification_delivery" ADD COLUMN "review_pending" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "notification_delivery" ADD COLUMN "allowed_ids" uuid[];
--> statement-breakpoint
ALTER TABLE "notification_delivery" ADD COLUMN "access_revision" bigint;
--> statement-breakpoint
CREATE INDEX "notification_delivery_batch" ON "notification_delivery" USING btree ("batch_id","notification_id") WHERE "notification_delivery"."status"='sending';
--> statement-breakpoint
CREATE INDEX "notification_delivery_review" ON "notification_delivery" USING btree ("attempted_at") WHERE "notification_delivery"."review_pending";
--> statement-breakpoint
ALTER TABLE "notification_delivery" ADD CONSTRAINT "notification_delivery_allowed_ids" CHECK (cardinality("notification_delivery"."allowed_ids") <= 16);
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
create function public.notification_delivery_approve(handle uuid, permitted uuid[]) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  -- NULL abandons a failed policy or audit decision. An empty array approves links only.
  if cardinality(permitted)>16 or exists (
    select id from unnest(permitted) id group by id having id is null or count(*)<>1
  ) or exists (
    select unnest(permitted) except select notification_id from (
      select notification_id from public.notification_delivery
      where batch_id=handle and status='sending' order by notification_id limit 16
    ) detail
  ) then raise exception 'notification authority outside batch'; end if;
  update public.notification_delivery set review_pending=false,allowed_ids=permitted
    where batch_id=handle and review_pending and status='sending'
      and attempted_at>clock_timestamp()-interval '10 seconds';
end $$;
revoke all on function public.notification_delivery_approve(uuid,uuid[]) from public;
grant execute on function public.notification_delivery_approve(uuid,uuid[]) to api_rw;
--> statement-breakpoint
create function public.notification_delivery_release(handle uuid) returns jsonb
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
    case when anchor.access_revision=current_revision and not n.withheld and n.id=any(anchor.allowed_ids)
      and octet_length(n.rule)+octet_length(n.metric)+octet_length(n.link)+octet_length(n."group"::text)
        +coalesce(octet_length(n.value::text),0)+coalesce(octet_length(n.change::text),0)<=2000
    then jsonb_build_object('rule',n.rule,'severity',n.severity,'metric',n.metric,'period',n.period,
      'group',n."group",'value',n.value::text,'change',n.change::text,'withheld',false,'link',n.link)
    else jsonb_build_object('withheld',true,'link',case when octet_length(n.link)<=512 then n.link else '/inbox' end)
    end order by n.id) into items
    from (select notification_id from public.notification_delivery
      where batch_id=handle and status='sending' order by notification_id limit 16) d
    join public.notification n on n.id=d.notification_id;
  return jsonb_build_object('email',address,'channel',anchor.channel,'items',items);
end $$;
revoke all on function public.notification_delivery_release(uuid) from public;
grant execute on function public.notification_delivery_release(uuid) to sync_grant_consumer;
--> statement-breakpoint
drop function public.notification_delivery_finish(uuid[],text,text);
--> statement-breakpoint
create function public.notification_delivery_finish(handle uuid,result text) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  update public.notification_delivery set status=case when result='ok' then 'done' else 'failed' end,
    reason=result,review_pending=false,allowed_ids=null
    where batch_id=handle and status='sending';
end $$;
revoke all on function public.notification_delivery_finish(uuid,text) from public;
grant execute on function public.notification_delivery_finish(uuid,text) to sync_grant_consumer;
