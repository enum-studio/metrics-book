CREATE TABLE "alert_channel_event" (
	"channel" text NOT NULL,
	"rule" text NOT NULL,
	"period" date NOT NULL,
	"sequence" integer NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"tries" integer DEFAULT 0 NOT NULL,
	"not_before" timestamp with time zone,
	"attempted_at" timestamp with time zone,
	"handle" uuid,
	"review_pending" boolean DEFAULT false NOT NULL,
	"access_revision" bigint,
	"approved" boolean DEFAULT false NOT NULL,
	"released_at" timestamp with time zone,
	"state" jsonb NOT NULL,
	"payload" jsonb,
	"slack_channel" text,
	"slack_ts" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_channel_event_pk" PRIMARY KEY("channel","rule","period","sequence"),
	CONSTRAINT "alert_channel_event_channel" CHECK ("alert_channel_event"."channel" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "alert_channel_event_rule" CHECK ("alert_channel_event"."rule" ~ '^[a-z][a-z0-9_]{0,249}$'),
	CONSTRAINT "alert_channel_event_sequence" CHECK ("alert_channel_event"."sequence" >= 1),
	CONSTRAINT "alert_channel_event_kind" CHECK ("alert_channel_event"."kind" in ('fired','changed')),
	CONSTRAINT "alert_channel_event_reason" CHECK ("alert_channel_event"."reason" is null or "alert_channel_event"."reason" in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','channel_disabled','expired','sender_failed','superseded','not_reviewed','no_longer_allowed','slack_channel_unlisted','slack_channel_missing','slack_channel_not_member','slack_channel_archived','slack_channel_shared','slack_channel_unchecked','slack_rights_missing','slack_token_refused','slack_refused','slack_busy')),
	CONSTRAINT "alert_channel_event_lifecycle" CHECK (("alert_channel_event"."status"='pending' and "alert_channel_event"."reason" is null and "alert_channel_event"."attempted_at" is null and "alert_channel_event"."handle" is null) or ("alert_channel_event"."status"='sending' and "alert_channel_event"."reason" is null and "alert_channel_event"."attempted_at" is not null and "alert_channel_event"."handle" is not null) or ("alert_channel_event"."status"='done' and "alert_channel_event"."reason"='ok' and "alert_channel_event"."attempted_at" is not null) or ("alert_channel_event"."status"='failed' and "alert_channel_event"."reason" is not null and "alert_channel_event"."reason"<>'ok')),
	CONSTRAINT "alert_channel_event_tries" CHECK ("alert_channel_event"."tries" between 0 and 3 and ("alert_channel_event"."not_before" is null or "alert_channel_event"."status"='pending')),
	CONSTRAINT "alert_channel_event_state" CHECK (jsonb_typeof("alert_channel_event"."state")='object' and octet_length("alert_channel_event"."state"::text) <= 262144),
	CONSTRAINT "alert_channel_event_payload" CHECK (("alert_channel_event"."payload" is null and not "alert_channel_event"."approved") or ("alert_channel_event"."payload" is null and "alert_channel_event"."status" in ('done','failed')) or ("alert_channel_event"."status"='sending' and "alert_channel_event"."approved" and jsonb_typeof("alert_channel_event"."payload")='object' and octet_length("alert_channel_event"."payload"::text) <= 24000 and "alert_channel_event"."payload" ?& array['message','reply'] and "alert_channel_event"."payload" - array['message','reply'] = '{}'::jsonb and jsonb_typeof("alert_channel_event"."payload"->'message') in ('array','null') and jsonb_typeof("alert_channel_event"."payload"->'reply') in ('array','null'))),
	CONSTRAINT "alert_channel_event_thread" CHECK (("alert_channel_event"."slack_channel" is null) = ("alert_channel_event"."slack_ts" is null) and ("alert_channel_event"."slack_channel" is null or ("alert_channel_event"."kind"='fired' and "alert_channel_event"."status"='done' and "alert_channel_event"."slack_channel" ~ '^[CG][A-Z0-9]{2,20}$' and "alert_channel_event"."slack_ts" ~ '^[0-9]{10}\.[0-9]{6}$')))
);
--> statement-breakpoint
CREATE TABLE "alert_channel_refusal" (
	"channel" text NOT NULL,
	"rule" text NOT NULL,
	"reason" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_channel_refusal_pk" PRIMARY KEY("channel","rule"),
	CONSTRAINT "alert_channel_refusal_channel" CHECK ("alert_channel_refusal"."channel" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "alert_channel_refusal_rule" CHECK ("alert_channel_refusal"."rule" ~ '^[a-z][a-z0-9_]{0,249}$'),
	CONSTRAINT "alert_channel_refusal_reason" CHECK ("alert_channel_refusal"."reason" in ('dataset_closed','row_rule','policy_tag','unavailable','too_many_groups'))
);
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_link";--> statement-breakpoint
ALTER TABLE "alert_check" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_check" ADD COLUMN "not_before" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "alert_channel_event_due" ON "alert_channel_event" USING btree ("created_at") WHERE "alert_channel_event"."status"='pending';--> statement-breakpoint
CREATE UNIQUE INDEX "alert_channel_event_handle" ON "alert_channel_event" USING btree ("handle") WHERE "alert_channel_event"."handle" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "alert_channel_event_open" ON "alert_channel_event" USING btree ("channel","rule","period") WHERE "alert_channel_event"."status" in ('pending','sending');--> statement-breakpoint
ALTER TABLE "alert_check" ADD CONSTRAINT "alert_check_attempts" CHECK ("alert_check"."attempts" between 0 and 3 and ("alert_check"."not_before" is null or "alert_check"."status"='pending'));--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_kind" CHECK (("notification"."kind"='alert' and "notification"."severity" is not null and "notification"."metric" is not null and "notification"."period" is not null
      and "notification"."question_id" is null and "notification"."question_event" is null and "notification"."question_label" is null and "notification"."question_routed_to" is null)
      or ("notification"."kind"='question' and "notification"."question_id" is not null and "notification"."question_event" in ('asked','answered','verified')
      and "notification"."rule"='question:'||"notification"."question_event" and "notification"."severity" is null and "notification"."metric" is null and "notification"."period" is null
      and "notification"."value" is null and "notification"."change" is null and "notification"."group"='{}'::jsonb and not "notification"."withheld" and "notification"."follow_up" is null
      and "notification"."catalog_sync_id" is null and "notification"."semantic_source_digest" is null and "notification"."personal_rule_id" is null
      and cardinality("notification"."unmasked_tags")=0
      and char_length("notification"."question_label") >= 1 and char_length("notification"."question_label") <= 200 and "notification"."question_label" !~ '[[:cntrl:]]'
      and char_length("notification"."question_routed_to") >= 1 and char_length("notification"."question_routed_to") <= 200 and "notification"."question_routed_to" !~ '[[:cntrl:]]')
      or ("notification"."kind"='delivery' and "notification"."group" ?& array['alert','channel','reason'] and "notification"."group" - array['alert','channel','reason']='{}'::jsonb
      and "notification"."rule"='delivery:'||("notification"."group"->>'alert') and "notification"."metric" is not null and "notification"."period" is not null and "notification"."severity" is null
      and "notification"."value" is null and "notification"."change" is null and not "notification"."withheld" and "notification"."follow_up" is null
      and "notification"."catalog_sync_id" is null and "notification"."semantic_source_digest" is null and "notification"."personal_rule_id" is null and "notification"."team_rule_id" is null
      and "notification"."question_id" is null and "notification"."question_event" is null and "notification"."question_label" is null and "notification"."question_routed_to" is null
      and cardinality("notification"."unmasked_tags")=0));--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_link" CHECK (("notification"."kind" in ('alert','delivery') and "notification"."link" ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$') or ("notification"."kind"='question' and "notification"."link"='/questions/'||"notification"."question_id"::text));
--> statement-breakpoint
-- No role writes either table: the functions below are the only writers.
revoke all on public.alert_channel_event,public.alert_channel_refusal from public,api_rw,jobs_rw,sync_grant_consumer,sync_result_writer;
--> statement-breakpoint
grant select on public.alert_channel_event,public.alert_channel_refusal to api_rw,backup_reader;
--> statement-breakpoint
-- A check that met a failure that can pass waits here for another try, so a restart keeps it.
grant update(attempts,not_before) on public.alert_check to api_rw;
--> statement-breakpoint
-- Saving an alert gives its check a new id, and with it all its tries again.
create function public.alert_check_restart() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  new.attempts=0;
  new.not_before=null;
  return new;
end $$;
--> statement-breakpoint
revoke all on function public.alert_check_restart() from public;
--> statement-breakpoint
create trigger alert_check_restart before update of id on public.alert_check
  for each row execute function public.alert_check_restart();
--> statement-breakpoint
-- What an admin reads in the inbox when a channel got nothing: the alert, the channel and
-- the reason, never a value or a group. At most one a week for each, so an alert checked
-- every hour tells it once. Its period is the Monday of that week.
create function public.alert_channel_notice(channel_name text,rule_name text,metric_name text,why text) returns void
language sql security definer set search_path=pg_catalog,pg_temp as $$
  insert into public.notification(recipient_user_id,kind,rule,metric,period,"group",withheld,link)
    select u.id,'delivery','delivery:'||rule_name,metric_name,
      date_trunc('week',clock_timestamp() at time zone 'UTC')::date,
      jsonb_build_object('alert',rule_name,'channel',channel_name,'reason',why),false,
      '/catalog/metrics/'||split_part(metric_name,'.',1)||'/'||split_part(metric_name,'.',2)
    from public."user" u where not u.banned and public.access_person(u.id)->'roles' ? 'admin'
    on conflict on constraint notification_once do nothing;
$$;
--> statement-breakpoint
revoke all on function public.alert_channel_notice(text,text,text,text) from public;
--> statement-breakpoint
-- What one check found for a channel an alert names: null when it could be read, else why the
-- channel gets nothing. It is decided before a number is compared, so it says nothing about
-- the limit. A refusal is kept until a later check can read the alert, so that whoever opens
-- the alert sees it.
create function public.alert_channel_refused(check_id uuid,channel_name text,rule_name text,metric_name text,why text) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  perform from public.alert_check c where c.id=check_id and c.status='pending' and c.personal_rule_id is null
    and c.team_rule_id is null and split_part(metric_name,'.',1)=any(c.datasets);
  if not found then raise insufficient_privilege; end if;
  if channel_name is null or channel_name !~ '^[a-z][a-z0-9_]{0,39}$' or rule_name is null or rule_name !~ '^[a-z][a-z0-9_]{0,249}$'
    or metric_name !~ '^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$'
    or why not in ('dataset_closed','row_rule','policy_tag','unavailable','too_many_groups') then
    raise exception 'alert channel refusal does not fit' using errcode='22023';
  end if;
  if why is null then
    delete from public.alert_channel_refusal r where (r.channel,r.rule)=(channel_name,rule_name);
    return;
  end if;
  insert into public.alert_channel_refusal(channel,rule,reason,checked_at) values(channel_name,rule_name,why,clock_timestamp())
    on conflict on constraint alert_channel_refusal_pk do update set reason=excluded.reason,checked_at=excluded.checked_at;
  perform public.alert_channel_notice(channel_name,rule_name,metric_name,why);
end $$;
--> statement-breakpoint
revoke all on function public.alert_channel_refused(uuid,text,text,text,text) from public;
--> statement-breakpoint
grant execute on function public.alert_channel_refused(uuid,text,text,text,text) to api_rw;
--> statement-breakpoint
-- Whether a stored state was read on the current catalog and source.
create function public.alert_channel_current(current_state jsonb) returns boolean
language sql stable security definer set search_path=pg_catalog,pg_temp as $$
  select exists (
    select from (select p.id from public.catalog_sync p where p.status='passed'
      order by p.started_at desc,p.id desc limit 1) c
    join public.catalog_node n on n.id='metric:'||(current_state->>'metric') and n.kind='metric'
    join public.catalog_node d on d.id='dataset:'||n.dataset and d.kind='dataset'
    where c.id::text=current_state->>'catalog_sync_id'
      and d.attrs->>'semantic_source_digest'=current_state->>'semantic_source_digest');
$$;
--> statement-breakpoint
revoke all on function public.alert_channel_current(jsonb) from public;
--> statement-breakpoint
-- The one way a claimed event ends without success. After a reason of the first list nothing
-- can have reached Slack and the cause can pass, so the event waits to be claimed again, at
-- most three more times, about 1, 5 and 15 minutes later. Each claim has a new handle, so the
-- sender that held the old one can send nothing, and the api decides afresh. A state read on
-- an older catalog stays so and is not tried again. Every other end is final and is told to
-- the admins, except that nothing new was left to say.
create function public.alert_channel_end(claim uuid,why text) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare ev public.alert_channel_event;
begin
  select e.* into ev from public.alert_channel_event e where e.handle=claim and e.status='sending' for update;
  if not found then return; end if;
  if why in ('not_reviewed','address','slack_busy','slack_channel_unchecked') and ev.tries<3
    and public.alert_channel_current(ev.state) then
    update public.alert_channel_event e set status='pending',tries=ev.tries+1,
      not_before=clock_timestamp()+case ev.tries when 0 then interval '1 minute' when 1 then interval '5 minutes' else interval '15 minutes' end,
      attempted_at=null,handle=null,review_pending=false,access_revision=null,approved=false,released_at=null,payload=null
      where e.handle=claim;
    return;
  end if;
  update public.alert_channel_event e set status='failed',reason=why,review_pending=false,payload=null where e.handle=claim;
  if why<>'superseded' then
    perform public.alert_channel_notice(ev.channel,ev.rule,ev.state->>'metric',why);
  end if;
end $$;
--> statement-breakpoint
revoke all on function public.alert_channel_end(uuid,text) from public;
--> statement-breakpoint
-- The groups a channel was shown for one metric and severity, or may have been: an
-- uncertain send is never repeated. After a reason listed here nothing can have reached
-- Slack, so the value counts as not told and the next check says it.
create function public.alert_channel_told(channel_name text,rule_name text,target_period date,current_state jsonb) returns jsonb
language sql stable security definer set search_path=pg_catalog,pg_temp as $$
  select coalesce(jsonb_agg(distinct v->'group'),'[]'::jsonb)
    from public.alert_channel_event e cross join lateral jsonb_array_elements(e.state->'over') v
    where (e.channel,e.rule,e.period)=(channel_name,rule_name,target_period) and e.released_at is not null
      and coalesce(e.reason,'') not in ('invalid','address','channel_disabled','slack_channel_unlisted','slack_channel_missing',
        'slack_channel_not_member','slack_channel_archived','slack_channel_shared','slack_channel_unchecked',
        'slack_rights_missing','slack_token_refused','slack_refused','slack_busy')
      and e.state->'metric'=current_state->'metric' and e.state->'severity'=current_state->'severity';
$$;
--> statement-breakpoint
revoke all on function public.alert_channel_told(text,text,date,jsonb) from public;
--> statement-breakpoint
grant execute on function public.alert_channel_told(text,text,date,jsonb) to api_rw;
--> statement-breakpoint
-- One call per channel, project alert and period of a check, with every value over the
-- limit. The first queues one message, a later value one reply in its thread. True when
-- an event waits to be sent.
create function public.alert_channel_queue(check_id uuid,channel_name text,rule_name text,target_period date,current_state jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  state_keys constant text[]=array['metric','severity','format','withheld','over_count','over','unmasked_tags',
    'catalog_sync_id','semantic_source_digest','personal_rule_id','team_rule_id','rule_revision'];
  check_datasets text[]; metric_name text; open_event public.alert_channel_event; first_event public.alert_channel_event;
  same boolean; told jsonb; next_sequence integer;
begin
  select c.datasets into check_datasets from public.alert_check c
    where c.id=check_id and c.status='pending' and c.personal_rule_id is null and c.team_rule_id is null;
  if not found then raise insufficient_privilege; end if;
  if channel_name is null or channel_name !~ '^[a-z][a-z0-9_]{0,39}$' or rule_name is null or rule_name !~ '^[a-z][a-z0-9_]{0,249}$'
    or target_period is null or jsonb_typeof(current_state) is distinct from 'object' then
    raise exception 'alert channel arguments do not fit' using errcode='22023';
  end if;
  -- A channel's state always shows its values and never a value behind a policy tag.
  if not (current_state ?& state_keys) or (current_state - state_keys)<>'{}'::jsonb
    or current_state->'withheld'<>'false'::jsonb or current_state->'unmasked_tags'<>'[]'::jsonb
    or current_state->'personal_rule_id'<>'null'::jsonb or current_state->'team_rule_id'<>'null'::jsonb
    or current_state->'rule_revision'<>'null'::jsonb
    or jsonb_typeof(current_state->'metric')<>'string' or current_state->>'metric' !~ '^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$'
    or jsonb_typeof(current_state->'severity')<>'string' or current_state->>'severity' not in ('critical','warning','info')
    or jsonb_typeof(current_state->'format') not in ('string','null') or char_length(coalesce(current_state->>'format',''))>64
    or jsonb_typeof(current_state->'catalog_sync_id')<>'string'
    or current_state->>'catalog_sync_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or jsonb_typeof(current_state->'semantic_source_digest')<>'string' or current_state->>'semantic_source_digest' !~ '^[0-9a-f]{64}$'
    or jsonb_typeof(current_state->'over_count')<>'number' or jsonb_typeof(current_state->'over')<>'array' then
    raise exception 'alert channel state does not fit' using errcode='22023';
  end if;
  if jsonb_array_length(current_state->'over') not between 1 and 500
    or (current_state->>'over_count')::numeric<>trunc((current_state->>'over_count')::numeric)
    or (current_state->>'over_count')::numeric<jsonb_array_length(current_state->'over')
    or exists (select from jsonb_array_elements(current_state->'over') e where case when jsonb_typeof(e)<>'object' then true
      else not (e ?& array['group','value','change']) or (e - array['group','value','change'])<>'{}'::jsonb
        or jsonb_typeof(e->'group')<>'object' or jsonb_typeof(e->'value')<>'string'
        or jsonb_typeof(e->'change') not in ('string','null') end) then
    raise exception 'alert channel state does not fit' using errcode='22023';
  end if;
  metric_name=current_state->>'metric';
  if not (split_part(metric_name,'.',1)=any(check_datasets)) then raise insufficient_privilege; end if;
  -- Only the current catalog, and no dataset with a row rule, as for a person.
  perform from (
    select p.id from public.catalog_sync p where p.status='passed' order by p.started_at desc,p.id desc limit 1
  ) c join public.catalog_node n on n.id='metric:'||metric_name and n.kind='metric'
  join public.catalog_node d on d.id='dataset:'||n.dataset and d.kind='dataset'
    where c.id=(current_state->>'catalog_sync_id')::uuid
      and d.attrs->>'semantic_source_digest'=current_state->>'semantic_source_digest'
      and d.attrs->'row_scoped'='false'::jsonb
      and not exists (
        select from unnest(n.datasets) dep(name)
        left join public.catalog_node p on p.id='dataset:'||dep.name and p.kind='dataset'
        where dep.name<>n.dataset and p.attrs->'row_scoped' is distinct from 'false'::jsonb
      );
  if not found then
    -- The alert was read before the catalog changed. A value the channel was never told
    -- fails the check, which then reads the alert again. On the current catalog the
    -- dataset has a row rule, which no later read changes.
    if public.alert_channel_current(current_state) then return false; end if;
    told=public.alert_channel_told(channel_name,rule_name,target_period,current_state);
    if exists (select from jsonb_array_elements(current_state->'over') c
        where not exists (select from jsonb_array_elements(told) p where p=c->'group')) then
      raise exception 'a newer catalog was published during the check' using errcode='40001';
    end if;
    return false;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('alert_channel_event:'||channel_name||':'||rule_name||':'||target_period::text,0));
  -- The one open event, waiting or being sent. Locked before anything is read of the others,
  -- so a send that ends meanwhile is seen as ended. One being sent decides what the next one
  -- is: the next check says what is left.
  select e.* into open_event from public.alert_channel_event e
    where (e.channel,e.rule,e.period)=(channel_name,rule_name,target_period) and e.status in ('pending','sending') for update;
  if open_event.status='sending' then return false; end if;
  -- The thread is the newest first message that arrived, while it is about the same metric
  -- and severity: a critical value is never a reply under a warning.
  select e.* into first_event from public.alert_channel_event e
    where (e.channel,e.rule,e.period)=(channel_name,rule_name,target_period) and e.kind='fired' and e.status='done'
    order by e.sequence desc limit 1;
  same=coalesce(first_event.slack_ts is not null and first_event.state->'metric'=current_state->'metric'
    and first_event.state->'severity'=current_state->'severity',false);
  -- One that still waits sends the newest state.
  if open_event.status='pending' then
    update public.alert_channel_event e set state=current_state,kind=case when same then 'changed' else 'fired' end
      where (e.channel,e.rule,e.period,e.sequence)=(channel_name,rule_name,target_period,open_event.sequence);
    return true;
  end if;
  told=public.alert_channel_told(channel_name,rule_name,target_period,current_state);
  if not exists (select from jsonb_array_elements(current_state->'over') c
      where not exists (select from jsonb_array_elements(told) p where p=c->'group')) then return false; end if;
  -- Only the first 500 ranked values are stored: past that a new rank can look like a new value.
  if told<>'[]'::jsonb and ((current_state->>'over_count')::numeric>jsonb_array_length(current_state->'over')
      or exists (select from public.alert_channel_event e where (e.channel,e.rule,e.period)=(channel_name,rule_name,target_period)
        and e.released_at is not null and (e.state->>'over_count')::numeric>jsonb_array_length(e.state->'over'))) then
    return false;
  end if;
  select coalesce(max(e.sequence),0)+1 into next_sequence from public.alert_channel_event e
    where (e.channel,e.rule,e.period)=(channel_name,rule_name,target_period);
  insert into public.alert_channel_event(channel,rule,period,sequence,kind,state)
    values(channel_name,rule_name,target_period,next_sequence,case when same then 'changed' else 'fired' end,current_state);
  perform pg_notify('notification_delivery','');
  return true;
end $$;
--> statement-breakpoint
revoke all on function public.alert_channel_queue(uuid,text,text,date,jsonb) from public;
--> statement-breakpoint
grant execute on function public.alert_channel_queue(uuid,text,text,date,jsonb) to api_rw;
--> statement-breakpoint
-- The api's decision on one claimed event, within ten seconds of the claim: 'send' with a
-- payload; 'refused' by the policies; 'nothing' when it has no new value left; or 'failed'
-- when it could not be decided, or not on the catalog it was read on. Only the first is sent,
-- and a failed one is tried again while its catalog is the current one.
create function public.alert_channel_approve(handle uuid,decision text,payload jsonb) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare body jsonb=$3; ev public.alert_channel_event;
begin
  if $2 is null or $2 not in ('send','refused','nothing','failed') or ($2='send')<>(body is not null) then
    raise exception 'alert channel decision does not fit' using errcode='22023';
  end if;
  select e.* into ev from public.alert_channel_event e
    where e.handle=$1 and e.status='sending' and e.review_pending for update;
  if not found then return; end if;
  if $2='send' then
    -- A late answer approves nothing; the release or the lane ends the event.
    if ev.attempted_at>clock_timestamp()-interval '10 seconds' then
      update public.alert_channel_event e set review_pending=false,approved=true,payload=body where e.handle=$1;
    end if;
    return;
  end if;
  perform public.alert_channel_end($1,case $2 when 'refused' then 'no_longer_allowed' when 'failed' then 'not_reviewed' else 'superseded' end);
end $$;
--> statement-breakpoint
revoke all on function public.alert_channel_approve(uuid,text,jsonb) from public;
--> statement-breakpoint
grant execute on function public.alert_channel_approve(uuid,text,jsonb) to api_rw;
--> statement-breakpoint
-- The lane's claim of the oldest event that is due. One left behind by a lost sender ends
-- first. After its release it may have arrived, so it is never sent again, and the admins are
-- told. Before it, nothing was sent, and it is tried again.
create function public.alert_channel_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare chosen public.alert_channel_event; lost record; claim uuid=gen_random_uuid(); observed timestamptz=clock_timestamp();
begin
  if not pg_try_advisory_xact_lock(hashtextextended('alert_channel_event',0)) then return null; end if;
  for lost in select e.handle,case when e.released_at is null then 'not_reviewed' else 'sender_failed' end as reason
    from public.alert_channel_event e where e.status='sending' and e.attempted_at<observed-interval '1 minute'
    order by e.attempted_at for update skip locked
  loop
    perform public.alert_channel_end(lost.handle,lost.reason);
  end loop;
  -- What waited two days is ended by reconciliation.
  select e.* into chosen from public.alert_channel_event e
    where e.status='pending' and e.created_at>=observed-interval '48 hours'
      and (e.not_before is null or e.not_before<=observed)
    order by e.created_at,e.channel,e.rule,e.period for update skip locked limit 1;
  if not found then return null; end if;
  update public.alert_channel_event e set status='sending',not_before=null,attempted_at=observed,handle=claim,review_pending=true,
    access_revision=(select a.revision from public.access_state a where a.id)
    where (e.channel,e.rule,e.period,e.sequence)=(chosen.channel,chosen.rule,chosen.period,chosen.sequence);
  return jsonb_build_object('handle',claim);
end $$;
--> statement-breakpoint
revoke all on function public.alert_channel_take() from public;
--> statement-breakpoint
grant execute on function public.alert_channel_take() to sync_grant_consumer;
--> statement-breakpoint
-- What the lane may send, once. Null while the api still decides. An answer of send false
-- needs no finish: the event ended here, or waits for another claim.
create function public.alert_channel_release(handle uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare ev public.alert_channel_event; thread public.alert_channel_event; current_revision bigint; metric_name text;
  ended text; observed timestamptz=clock_timestamp(); refused constant jsonb='{"send":false}';
begin
  select a.revision into current_revision from public.access_state a where a.id for share;
  select e.* into ev from public.alert_channel_event e where e.handle=$1 for update;
  if not found or ev.status<>'sending' or ev.released_at is not null then return refused; end if;
  if ev.attempted_at>observed-interval '10 seconds' and ev.review_pending then return null; end if;
  if ev.kind='changed' then
    select e.* into thread from public.alert_channel_event e
      where (e.channel,e.rule,e.period)=(ev.channel,ev.rule,ev.period) and e.kind='fired' and e.status='done'
      order by e.sequence desc limit 1;
  end if;
  -- Not decided in time, or on access or a catalog that changed since. The first is tried
  -- again and decided on the access of then. A changed catalog is told to the admins: a
  -- deploy or a catalog job alone asks for no other check.
  if ev.attempted_at<=observed-interval '10 seconds' or not ev.approved
    or ev.access_revision is distinct from current_revision or not public.alert_channel_current(ev.state) then
    ended='not_reviewed';
  elsif ev.kind='changed' and (thread.slack_ts is null or thread.state->'metric' is distinct from ev.state->'metric'
      or thread.state->'severity' is distinct from ev.state->'severity') then
    ended='invalid';
  end if;
  if ended is not null then
    perform public.alert_channel_end($1,ended);
    return refused;
  end if;
  update public.alert_channel_event e set released_at=observed where e.handle=$1;
  metric_name=ev.state->>'metric';
  return jsonb_build_object('send',true,'channel_name',ev.channel,'rule',ev.rule,'kind',ev.kind,'payload',ev.payload,
    'link','/settings/alerts?alert='||ev.rule||'&period='||to_char(ev.period::timestamp,'YYYY-MM-DD'),
    'metric_link','/catalog/metrics/'||split_part(metric_name,'.',1)||'/'||split_part(metric_name,'.',2),
    'slack_thread',case when ev.kind='changed' then jsonb_build_object('channel',thread.slack_channel,'ts',thread.slack_ts) end);
end $$;
--> statement-breakpoint
revoke all on function public.alert_channel_release(uuid) from public;
--> statement-breakpoint
grant execute on function public.alert_channel_release(uuid) to sync_grant_consumer;
--> statement-breakpoint
-- The lane's result. One that is not ok ends as `alert_channel_end` says. A name that now stands for
-- another Slack channel starts there with a first message: nothing was sent yet.
create function public.alert_channel_finish(handle uuid,result text,reference jsonb) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare ev public.alert_channel_event; answer jsonb; fits boolean;
begin
  if result is null or result not in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback',
      'channel_disabled','sender_failed','slack_channel_unlisted','slack_channel_missing','slack_channel_not_member',
      'slack_channel_archived','slack_channel_shared','slack_channel_unchecked','slack_rights_missing','slack_token_refused',
      'slack_refused','slack_busy','slack_channel_changed') then
    raise exception 'alert channel result is not one the lane sends' using errcode='22023';
  end if;
  select e.* into ev from public.alert_channel_event e where e.handle=$1 and e.status='sending' for update;
  if not found then return; end if;
  if ev.released_at is null and result<>'sender_failed' then
    raise exception 'an alert cannot be sent to a channel before its release' using errcode='22023';
  end if;
  if ev.released_at is null then
    perform public.alert_channel_end($1,'not_reviewed');
    return;
  end if;
  if result='slack_channel_changed' then
    if ev.kind<>'changed' then
      raise exception 'alert channel result does not fit its event' using errcode='22023';
    end if;
    update public.alert_channel_event e set status='pending',kind='fired',attempted_at=null,handle=null,review_pending=false,
      access_revision=null,approved=false,released_at=null,payload=null where e.handle=$1;
    return;
  end if;
  if result<>'ok' then
    perform public.alert_channel_end($1,result);
    return;
  end if;
  answer=case when jsonb_typeof(reference)='object' then reference else '{}'::jsonb end;
  fits=coalesce(ev.kind='fired' and answer->>'channel' ~ '^[CG][A-Z0-9]{2,20}$'
    and answer->>'ts' ~ '^[0-9]{10}\.[0-9]{6}$',false);
  update public.alert_channel_event e set status='done',reason=result,review_pending=false,payload=null,slack_channel=case when fits then answer->>'channel' end,
    slack_ts=case when fits then answer->>'ts' end where e.handle=$1;
end $$;
--> statement-breakpoint
revoke all on function public.alert_channel_finish(uuid,text,jsonb) from public;
--> statement-breakpoint
grant execute on function public.alert_channel_finish(uuid,text,jsonb) to sync_grant_consumer;
--> statement-breakpoint
-- Reconciliation also ends and expires what waits for a channel; the rest is as 0144 wrote it.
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
