create function public.notification_timezone_valid(zone text) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select from pg_timezone_names where name=zone)
$$;
--> statement-breakpoint
CREATE TABLE "notification_delivery" (
	"notification_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"due_at" timestamp with time zone NOT NULL,
	"batch_key" text NOT NULL,
	"attempted_at" timestamp with time zone,
	CONSTRAINT "notification_delivery_notification_id_channel_pk" PRIMARY KEY("notification_id","channel"),
	CONSTRAINT "notification_delivery_channel" CHECK ("notification_delivery"."channel" in ('inbox','email','slack')),
	CONSTRAINT "notification_delivery_status" CHECK ("notification_delivery"."status" in ('pending','sending','done','failed')),
	CONSTRAINT "notification_delivery_reason" CHECK ("notification_delivery"."reason" is null or "notification_delivery"."reason" in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','slack_user_not_found','provider_refused','channel_disabled','recipient_unavailable','sender_failed')),
	CONSTRAINT "notification_delivery_state" CHECK (("notification_delivery"."status"='pending' and "notification_delivery"."reason" is null and "notification_delivery"."attempted_at" is null) or ("notification_delivery"."status"='sending' and "notification_delivery"."reason" is null and "notification_delivery"."attempted_at" is not null) or ("notification_delivery"."status"='done' and "notification_delivery"."reason"='ok' and "notification_delivery"."attempted_at" is not null) or ("notification_delivery"."status"='failed' and "notification_delivery"."reason" is not null and "notification_delivery"."reason"<>'ok'))
);
--> statement-breakpoint
CREATE TABLE "notification_setting" (
	"user_id" text PRIMARY KEY NOT NULL,
	"channels" text[] DEFAULT '{inbox}'::text[] NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"quiet_start" text,
	"quiet_end" text,
	"digest" text DEFAULT 'off' NOT NULL,
	"digest_hour" integer DEFAULT 8 NOT NULL,
	CONSTRAINT "notification_setting_channels" CHECK ("notification_setting"."channels" <@ array['inbox','email','slack']::text[] and array_position("notification_setting"."channels",null) is null and cardinality("notification_setting"."channels")<=3),
	CONSTRAINT "notification_setting_timezone" CHECK (public.notification_timezone_valid("notification_setting"."timezone")),
	CONSTRAINT "notification_setting_quiet" CHECK (("notification_setting"."quiet_start" is null and "notification_setting"."quiet_end" is null) or ("notification_setting"."quiet_start" is not null and "notification_setting"."quiet_end" is not null and "notification_setting"."quiet_start" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and "notification_setting"."quiet_end" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and "notification_setting"."quiet_start"<>"notification_setting"."quiet_end")),
	CONSTRAINT "notification_setting_digest" CHECK ("notification_setting"."digest" in ('off','daily') and "notification_setting"."digest_hour" between 0 and 23)
);
--> statement-breakpoint
ALTER TABLE "notification_delivery" ADD CONSTRAINT "notification_delivery_notification_id_notification_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notification"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_setting" ADD CONSTRAINT "notification_setting_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_delivery_due" ON "notification_delivery" USING btree ("due_at") WHERE "notification_delivery"."status"='pending';
--> statement-breakpoint
revoke all on public.notification_setting,public.notification_delivery from public,api_rw,jobs_rw,sync_grant_consumer;
grant select,insert,update on public.notification_setting to api_rw;
grant select on public.notification_delivery to api_rw;
grant select on public.notification_setting,public.notification_delivery to backup_reader;
--> statement-breakpoint
create function public.notification_due(setting public.notification_setting, observed timestamptz) returns timestamptz
language plpgsql stable set search_path=pg_catalog,pg_temp as $$
declare local_time timestamp; target timestamp;
begin
  local_time=observed at time zone setting.timezone;
  target=local_time;
  if setting.digest='daily' then
    target=date_trunc('day',local_time)+make_interval(hours=>setting.digest_hour);
    if target<=local_time then target=target+interval '1 day'; end if;
  end if;
  if setting.quiet_start is not null then
    if setting.quiet_start<setting.quiet_end then
      if target::time>=setting.quiet_start::time and target::time<setting.quiet_end::time then
        target=target::date+setting.quiet_end::time;
      end if;
    elsif target::time>=setting.quiet_start::time then
      target=(target::date+1)+setting.quiet_end::time;
    elsif target::time<setting.quiet_end::time then
      target=target::date+setting.quiet_end::time;
    end if;
  end if;
  return greatest(observed,target at time zone setting.timezone);
end $$;
revoke all on function public.notification_due(public.notification_setting,timestamptz) from public;
--> statement-breakpoint
create function public.notification_queue(target uuid, enabled text[]) returns uuid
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
revoke all on function public.notification_queue(uuid,text[]) from public;
grant execute on function public.notification_queue(uuid,text[]) to api_rw;
--> statement-breakpoint
create function public.notification_delivery_take() returns jsonb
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
--> statement-breakpoint
create function public.notification_delivery_finish(identifiers uuid[],channel_name text,result text) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  update public.notification_delivery set status=case when result='ok' then 'done' else 'failed' end,reason=result
    where notification_id=any(identifiers) and channel=channel_name and status='sending';
end $$;
revoke all on function public.notification_delivery_finish(uuid[],text,text) from public;
grant execute on function public.notification_delivery_finish(uuid[],text,text) to sync_grant_consumer;

--> statement-breakpoint
create function public.notification_settings_reschedule() returns trigger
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
revoke all on function public.notification_settings_reschedule() from public;
create trigger notification_settings_reschedule after update on public.notification_setting
  for each row execute function public.notification_settings_reschedule();
