CREATE TABLE "alert_message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"recipient_user_id" text NOT NULL,
	"channel" text NOT NULL,
	"rule" text NOT NULL,
	"period" date NOT NULL,
	"slack_channel" text,
	"slack_ts" text,
	"email_id" text,
	"sequence" integer DEFAULT 0 NOT NULL,
	"state" jsonb,
	"withdrawn_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_message_target" UNIQUE("recipient_user_id","channel","rule","period"),
	CONSTRAINT "alert_message_scope" UNIQUE("id","recipient_user_id","channel","rule"),
	CONSTRAINT "alert_message_channel" CHECK ("alert_message"."channel" in ('email','slack')),
	CONSTRAINT "alert_message_rule" CHECK (char_length("alert_message"."rule") between 1 and 200),
	CONSTRAINT "alert_message_sequence" CHECK ("alert_message"."sequence" >= 0),
	CONSTRAINT "alert_message_slack_reference" CHECK (("alert_message"."slack_channel" is null) = ("alert_message"."slack_ts" is null) and ("alert_message"."slack_channel" is null or ("alert_message"."channel"='slack' and "alert_message"."slack_channel" ~ '^[DCG][A-Z0-9]{2,20}$' and "alert_message"."slack_ts" ~ '^[0-9]{10}\.[0-9]{6}$'))),
	CONSTRAINT "alert_message_email_reference" CHECK ("alert_message"."email_id" is null or ("alert_message"."channel"='email' and "alert_message"."email_id" ~ '^[A-Za-z0-9-]{1,64}$')),
	CONSTRAINT "alert_message_state" CHECK ("alert_message"."state" is null or (jsonb_typeof("alert_message"."state")='object' and octet_length("alert_message"."state"::text) <= 262144))
);
--> statement-breakpoint
CREATE TABLE "alert_message_event" (
	"message_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"recipient_user_id" text NOT NULL,
	"channel" text NOT NULL,
	"rule" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"due_at" timestamp with time zone NOT NULL,
	"attempted_at" timestamp with time zone,
	"handle" uuid,
	"review_pending" boolean DEFAULT false NOT NULL,
	"access_revision" bigint,
	"outcome" text,
	"released_at" timestamp with time zone,
	"state" jsonb NOT NULL,
	"payload" jsonb,
	"email_day" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_message_event_message_id_sequence_pk" PRIMARY KEY("message_id","sequence"),
	CONSTRAINT "alert_message_event_sequence" CHECK ("alert_message_event"."sequence" >= 1),
	CONSTRAINT "alert_message_event_kind" CHECK ("alert_message_event"."kind" in ('fired','changed')),
	CONSTRAINT "alert_message_event_status" CHECK ("alert_message_event"."status" in ('pending','sending','done','failed','cancelled')),
	CONSTRAINT "alert_message_event_reason" CHECK ("alert_message_event"."reason" is null or "alert_message_event"."reason" in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','slack_user_not_found','provider_refused','channel_disabled','recipient_unavailable','sender_failed','no_longer_allowed')),
	CONSTRAINT "alert_message_event_lifecycle" CHECK (("alert_message_event"."status"='pending' and "alert_message_event"."reason" is null and "alert_message_event"."attempted_at" is null and "alert_message_event"."handle" is null) or ("alert_message_event"."status"='sending' and "alert_message_event"."reason" is null and "alert_message_event"."attempted_at" is not null and "alert_message_event"."handle" is not null) or ("alert_message_event"."status"='done' and "alert_message_event"."reason"='ok' and "alert_message_event"."attempted_at" is not null) or ("alert_message_event"."status"='failed' and "alert_message_event"."reason" is not null and "alert_message_event"."reason"<>'ok') or ("alert_message_event"."status"='cancelled' and "alert_message_event"."reason" is null)),
	CONSTRAINT "alert_message_event_outcome" CHECK ("alert_message_event"."outcome" is null or "alert_message_event"."outcome" in ('send','withheld')),
	CONSTRAINT "alert_message_event_state" CHECK (jsonb_typeof("alert_message_event"."state")='object' and octet_length("alert_message_event"."state"::text) <= 262144),
	CONSTRAINT "alert_message_event_payload" CHECK ("alert_message_event"."payload" is null or ("alert_message_event"."status"='sending' and "alert_message_event"."outcome" is not null and "alert_message_event"."outcome"='send' and jsonb_typeof("alert_message_event"."payload")='object' and octet_length("alert_message_event"."payload"::text) <= 24000 and (("alert_message_event"."channel"='slack' and "alert_message_event"."payload" ?& array['message','reply'] and "alert_message_event"."payload" - array['message','reply'] = '{}'::jsonb and jsonb_typeof("alert_message_event"."payload"->'message') in ('array','null') and jsonb_typeof("alert_message_event"."payload"->'reply') in ('array','null')) or ("alert_message_event"."channel"='email' and "alert_message_event"."payload" ?& array['subject','text','html'] and "alert_message_event"."payload" - array['subject','text','html'] = '{}'::jsonb and jsonb_typeof("alert_message_event"."payload"->'subject')='string' and jsonb_typeof("alert_message_event"."payload"->'text')='string' and jsonb_typeof("alert_message_event"."payload"->'html')='string')))),
	CONSTRAINT "alert_message_event_email_day" CHECK (("alert_message_event"."email_day" is not null) = ("alert_message_event"."channel"='email' and "alert_message_event"."kind"='changed'))
);
--> statement-breakpoint
ALTER TABLE "alert_message" ADD CONSTRAINT "alert_message_recipient_user_id_user_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_message_event" ADD CONSTRAINT "alert_message_event_message_fk" FOREIGN KEY ("message_id","recipient_user_id","channel","rule") REFERENCES "public"."alert_message"("id","recipient_user_id","channel","rule") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_message_period" ON "alert_message" USING btree ("period");--> statement-breakpoint
CREATE INDEX "alert_message_event_due" ON "alert_message_event" USING btree ("due_at") WHERE "alert_message_event"."status"='pending';--> statement-breakpoint
CREATE INDEX "alert_message_event_review" ON "alert_message_event" USING btree ("attempted_at") WHERE "alert_message_event"."review_pending";--> statement-breakpoint
CREATE UNIQUE INDEX "alert_message_event_handle" ON "alert_message_event" USING btree ("handle") WHERE "alert_message_event"."handle" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "alert_message_event_pending" ON "alert_message_event" USING btree ("message_id") WHERE "alert_message_event"."status"='pending';--> statement-breakpoint
CREATE UNIQUE INDEX "alert_message_event_fired" ON "alert_message_event" USING btree ("message_id") WHERE "alert_message_event"."kind"='fired' and "alert_message_event"."status" in ('pending','sending');--> statement-breakpoint
CREATE UNIQUE INDEX "alert_message_event_email_day_once" ON "alert_message_event" USING btree ("recipient_user_id","rule","email_day") WHERE "alert_message_event"."channel"='email' and "alert_message_event"."kind"='changed' and ("alert_message_event"."status" in ('pending','sending') or "alert_message_event"."released_at" is not null);--> statement-breakpoint
-- No role writes either table: the five functions below are the only writers.
revoke all on public.alert_message,public.alert_message_event from public,api_rw,jobs_rw,sync_grant_consumer,sync_result_writer;
--> statement-breakpoint
grant select on public.alert_message,public.alert_message_event to api_rw,backup_reader;
--> statement-breakpoint
-- One call per recipient, rule and period of a check. The inbox rows keep the legacy
-- queue exactly; a daily digest keeps every channel there. Otherwise email and Slack
-- get one message per period, and a later check adds at most one event to it.
create function public.alert_message_queue(check_id uuid,recipient text,rule_name text,target_period date,
  new_ids uuid[],current_state jsonb,enabled text[]) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  state_keys constant text[]=array['metric','severity','format','withheld','over_count','over','unmasked_tags',
    'catalog_sync_id','semantic_source_digest','personal_rule_id','team_rule_id','rule_revision'];
  uuid_form constant text='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  nothing constant jsonb='{"digest":false,"events":[]}';
  check_personal uuid; check_team uuid; check_datasets text[];
  personal_id uuid; team_id uuid; rule_rev uuid; metric_name text; generation uuid;
  setting public.notification_setting; wanted jsonb; observed timestamptz=clock_timestamp(); due timestamptz;
  queued uuid[]; item uuid; channel_name text; msg public.alert_message; told jsonb; fresh boolean; gained boolean; left_once boolean;
  first_here boolean; acknowledged boolean; follow boolean; next_sequence integer; created integer; events jsonb='[]'::jsonb;
begin
  select c.personal_rule_id,c.team_rule_id,c.datasets into check_personal,check_team,check_datasets
    from public.alert_check c where c.id=check_id and c.status='pending';
  if not found then raise insufficient_privilege; end if;
  -- The state is what the reviewer renders and later checks compare with: its shape is fixed.
  if recipient is null or target_period is null or rule_name is null or char_length(rule_name) not between 1 and 200
    or jsonb_typeof(current_state) is distinct from 'object' then
    raise exception 'alert message arguments do not fit' using errcode='22023';
  end if;
  if not (current_state ?& state_keys) or (current_state - state_keys)<>'{}'::jsonb
    or jsonb_typeof(current_state->'metric') is distinct from 'string'
    or current_state->>'metric' !~ '^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$'
    or jsonb_typeof(current_state->'severity') is distinct from 'string'
    or current_state->>'severity' not in ('critical','warning','info')
    or jsonb_typeof(current_state->'format') not in ('string','null')
    or char_length(coalesce(current_state->>'format',''))>64
    or jsonb_typeof(current_state->'withheld') is distinct from 'boolean'
    or jsonb_typeof(current_state->'over') is distinct from 'array'
    or jsonb_typeof(current_state->'unmasked_tags') is distinct from 'array'
    or jsonb_typeof(current_state->'over_count') is distinct from 'number'
    or jsonb_typeof(current_state->'catalog_sync_id') is distinct from 'string'
    or current_state->>'catalog_sync_id' !~ uuid_form
    or jsonb_typeof(current_state->'semantic_source_digest') is distinct from 'string'
    or current_state->>'semantic_source_digest' !~ '^[0-9a-f]{64}$'
    or jsonb_typeof(current_state->'personal_rule_id') not in ('string','null')
    or jsonb_typeof(current_state->'team_rule_id') not in ('string','null')
    or jsonb_typeof(current_state->'rule_revision') not in ('string','null') then
    raise exception 'alert message state does not fit' using errcode='22023';
  end if;
  if (current_state->>'personal_rule_id' is not null and current_state->>'personal_rule_id' !~ uuid_form)
    or (current_state->>'team_rule_id' is not null and current_state->>'team_rule_id' !~ uuid_form)
    or (current_state->>'rule_revision' is not null and current_state->>'rule_revision' !~ uuid_form)
    or (current_state->>'personal_rule_id' is not null and current_state->>'team_rule_id' is not null)
    or ((current_state->>'rule_revision' is not null)
      <> (current_state->>'personal_rule_id' is not null or current_state->>'team_rule_id' is not null))
    or jsonb_array_length(current_state->'over')>500
    or (current_state->>'over_count')::numeric<>trunc((current_state->>'over_count')::numeric)
    or (current_state->>'over_count')::numeric<jsonb_array_length(current_state->'over')
    or exists (select from jsonb_array_elements(current_state->'over') e where case when jsonb_typeof(e)<>'object' then true
      else not (e ?& array['group','value','change']) or (e - array['group','value','change'])<>'{}'::jsonb
        or jsonb_typeof(e->'group')<>'object' or jsonb_typeof(e->'value')<>'string'
        or jsonb_typeof(e->'change') not in ('string','null') end)
    or exists (select from jsonb_array_elements(current_state->'unmasked_tags') t where jsonb_typeof(t)<>'string')
    or array(select t from jsonb_array_elements_text(current_state->'unmasked_tags') t)
      is distinct from array(select d.t from (select distinct t from jsonb_array_elements_text(current_state->'unmasked_tags') t) d
        order by d.t collate "C")
    or ((current_state->'withheld')='true'::jsonb and (current_state->'format'<>'null'::jsonb
      or (current_state->>'over_count')::numeric<>0 or current_state->'over'<>'[]'::jsonb
      or current_state->'unmasked_tags'<>'[]'::jsonb)) then
    raise exception 'alert message state does not fit' using errcode='22023';
  end if;
  metric_name=current_state->>'metric';
  personal_id=(current_state->>'personal_rule_id')::uuid;
  team_id=(current_state->>'team_rule_id')::uuid;
  rule_rev=(current_state->>'rule_revision')::uuid;
  -- The rule name is the one notification_apply stores for the same rule.
  if (personal_id is not null and rule_name<>'personal_'||replace(personal_id::text,'-',''))
    or (team_id is not null and rule_name<>'team_'||replace(team_id::text,'-',''))
    or (personal_id is null and rule_name ~ '^personal_[0-9a-f]{32}$')
    or (team_id is null and rule_name ~ '^team_') then
    raise exception 'alert message rule does not fit its state' using errcode='22023';
  end if;
  if not (split_part(metric_name,'.',1)=any(check_datasets)) then raise insufficient_privilege; end if;
  perform from public.access_state a where a.id for share;
  select s.* into setting from public.notification_setting s where s.user_id=recipient for share of s;
  if not found then
    setting.channels=array['inbox']; setting.timezone='UTC'; setting.digest='off'; setting.digest_hour=8;
    setting.rule_channels='{}'::jsonb;
  end if;
  -- Only this recipient's rows of this rule and period reach the legacy queue.
  queued=array(select n.id from public.notification n where n.id=any(coalesce(new_ids,'{}'::uuid[]))
    and n.recipient_user_id=recipient and n.rule=rule_name and n.period=target_period order by n.id);
  if setting.digest='daily' then
    foreach item in array queued loop perform public.notification_queue(item,enabled); end loop;
    return jsonb_build_object('digest',true,'events','[]'::jsonb);
  end if;
  foreach item in array queued loop perform public.notification_queue(item,'{}'::text[]); end loop;
  -- The guards of notification_apply, checked again for the message.
  perform from public."user" u where u.id=recipient and not u.banned;
  if not found then return nothing; end if;
  if (check_personal is not null and check_personal is distinct from personal_id)
    or (check_team is not null and check_team is distinct from team_id) then
    return nothing;
  end if;
  if personal_id is not null then
    perform from public.personal_alert_rule r where r.id=personal_id and r.user_id=recipient and r.enabled
      and r.revision=rule_rev and r.metric=metric_name and r.severity=current_state->>'severity' for share of r;
    if not found then return nothing; end if;
  end if;
  if team_id is not null then
    perform from public.team_alert_rule r where r.id=team_id and r.enabled and r.revision=rule_rev
      and r.metric=metric_name and r.severity=current_state->>'severity'
      and public.access_person(recipient)->'roles' ? r.role
      and not exists(select from public.team_alert_mute m where m.rule_id=r.id and m.user_id=recipient)
      for share of r;
    if not found then return nothing; end if;
  end if;
  select c.id into generation from (
    select p.id from public.catalog_sync p where p.status='passed' order by p.started_at desc,p.id desc limit 1
  ) c join public.catalog_node n on n.id='metric:'||metric_name and n.kind='metric'
  join public.catalog_node d on d.id='dataset:'||n.dataset and d.kind='dataset'
    where c.id=(current_state->>'catalog_sync_id')::uuid
      and d.attrs->>'semantic_source_digest'=current_state->>'semantic_source_digest'
      and (d.attrs->'row_scoped'='false'::jsonb or (
        d.attrs->'row_scoped'='true'::jsonb and (current_state->'withheld')='true'::jsonb))
      and not exists (
        select from unnest(n.datasets) dep(name)
        left join public.catalog_node p on p.id='dataset:'||dep.name and p.kind='dataset'
        where dep.name<>n.dataset and p.attrs->'row_scoped' is distinct from 'false'::jsonb
      );
  if generation is null then
    -- notification_apply just wrote these rows under the same rule, so a catalog was
    -- published in between. Refusing undoes them, and the next check finds them new. A
    -- person only the inbox reaches has nothing to wait for and keeps them.
    if cardinality(queued)>0 and coalesce(setting.rule_channels->rule_name,to_jsonb(setting.channels))
        ?| array_remove(enabled,'inbox') then
      raise exception 'a newer catalog was published during the check' using errcode='40001';
    end if;
    return nothing;
  end if;
  wanted=coalesce(setting.rule_channels->rule_name,to_jsonb(setting.channels));
  setting.digest='off';
  due=public.notification_due(setting,observed);
  for channel_name in select c from unnest(array['email','slack']) c
      where wanted ? c and c=any(coalesce(enabled,'{}'::text[])) order by c loop
    insert into public.alert_message(recipient_user_id,channel,rule,period)
      values(recipient,channel_name,rule_name,target_period)
      on conflict on constraint alert_message_target do nothing;
    select m.* into strict msg from public.alert_message m where m.recipient_user_id=recipient
      and m.channel=channel_name and m.rule=rule_name and m.period=target_period for update;
    continue when msg.withdrawn_at is not null;
    -- A thread is one metric and one severity, as an inbox entry is: a critical value
    -- is never a reply under a warning, nor one metric's value under another's.
    acknowledged=msg.sequence>0 and (channel_name='email' or msg.slack_ts is not null)
      and msg.state->'metric'=current_state->'metric' and msg.state->'severity'=current_state->'severity';
    -- A pending event sends the newest state at its own due time. A change that no longer
    -- fits the thread becomes a first message, unless one is being sent right now.
    update public.alert_message_event e set state=current_state,
      kind=case when acknowledged then e.kind else 'fired' end,
      email_day=case when acknowledged then e.email_day end
      where e.message_id=msg.id and e.status='pending' and (acknowledged or e.kind='fired' or not exists (
        select from public.alert_message_event o where o.message_id=msg.id and o.kind='fired' and o.status='sending'));
    continue when found;
    select coalesce(max(e.sequence),0)+1,not coalesce(bool_or(t.here),false),coalesce(bool_or(t.here and e.released_at is not null),false)
      into next_sequence,first_here,left_once from public.alert_message_event e
      cross join lateral (select e.state->'metric'=current_state->'metric'
        and e.state->'severity'=current_state->'severity' as here) t
      where e.message_id=msg.id;
    -- The groups this person was shown for this metric and severity, or may have been: an
    -- uncertain send is never repeated. An event the lane never got to send, or one sent
    -- without its numbers, has told nobody a value. A value the delivery queue carries on
    -- this channel, such as in a digest, counts too.
    select coalesce(jsonb_agg(distinct t.g),'[]'::jsonb) into told from (
      select v->'group' as g from public.alert_message_event e
        cross join lateral jsonb_array_elements(case when jsonb_typeof(e.state->'over')='array'
          then e.state->'over' else '[]'::jsonb end) v
        where e.message_id=msg.id and e.released_at is not null and e.outcome='send'
          and e.state->'metric'=current_state->'metric' and e.state->'severity'=current_state->'severity'
      union all
      select n."group" from public.notification n join public.notification_delivery d on d.notification_id=n.id
        where n.recipient_user_id=recipient and n.rule=rule_name and n.period=target_period and not n.withheld
          and n.metric=metric_name and n.severity=current_state->>'severity'
          and d.channel=channel_name and d.status in ('pending','sending','done')) t;
    fresh=exists (select from jsonb_array_elements(current_state->'over') c
      where not exists (select from jsonb_array_elements(told) p where p=c->'group'));
    -- Only the first 500 ranked values are stored. Past that, now or in an earlier
    -- message, a new rank can look like a new value: it counts only with a new inbox row.
    gained=fresh and (cardinality(queued)>0 or (
        (current_state->>'over_count')::numeric=jsonb_array_length(current_state->'over')
        and not exists (select from public.alert_message_event e where e.message_id=msg.id and e.released_at is not null
          and e.outcome='send' and e.state->'metric'=current_state->'metric' and e.state->'severity'=current_state->'severity'
          and (e.state->>'over_count')::numeric>jsonb_array_length(e.state->'over'))));
    created=0;
    if not acknowledged then
      -- A first message needs something new in the inbox, or an earlier one that never
      -- left. Without either, this person heard of it another way: before this table
      -- existed, in a digest, or on the channel they had then. A new severity or metric
      -- can find its first message held back by one being sent, so there the inbox rows
      -- themselves say what is new.
      follow=case when first_here then cardinality(queued)>0 or (next_sequence>1 and exists (
            select from public.notification n join jsonb_array_elements(current_state->'over') c on c->'group'=n."group"
              where n.recipient_user_id=recipient and n.rule=rule_name and n.period=target_period and not n.withheld
                and n.metric=metric_name and n.severity=current_state->>'severity'
                and not exists (select from jsonb_array_elements(told) p where p=n."group")))
        when not left_once then told='[]'::jsonb or fresh else gained end;
      if follow then
        insert into public.alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,due_at,state)
          values(msg.id,next_sequence,recipient,channel_name,rule_name,'fired',due,current_state) on conflict do nothing;
        get diagnostics created=row_count;
        if created>0 then
          events=events||jsonb_build_array(jsonb_build_object('channel',channel_name,'kind','fired','sequence',next_sequence));
        end if;
      end if;
      continue;
    end if;
    continue when not gained;
    -- One more email per person, rule and the local day it is due. The unique index
    -- decides among those queued; quiet hours can move one to another day than its own.
    continue when channel_name='email' and exists (select from public.alert_message_event e
      where e.recipient_user_id=recipient and e.rule=rule_name and e.channel='email' and e.kind='changed'
        and (e.released_at at time zone setting.timezone)::date=(due at time zone setting.timezone)::date);
    insert into public.alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,due_at,state,email_day)
      values(msg.id,next_sequence,recipient,channel_name,rule_name,'changed',due,current_state,
        case when channel_name='email' then (due at time zone setting.timezone)::date end)
      on conflict do nothing;
    get diagnostics created=row_count;
    if created>0 then
      events=events||jsonb_build_array(jsonb_build_object('channel',channel_name,'kind','changed','sequence',next_sequence));
    end if;
  end loop;
  perform pg_notify('notification_delivery','');
  return jsonb_build_object('digest',false,'events',events);
end $$;
--> statement-breakpoint
revoke all on function public.alert_message_queue(uuid,text,text,date,uuid[],jsonb,text[]) from public;
--> statement-breakpoint
grant execute on function public.alert_message_queue(uuid,text,text,date,uuid[],jsonb,text[]) to api_rw;
--> statement-breakpoint
-- The api's decision on one claimed event, within ten seconds of the claim. A null
-- outcome abandons it: release ends it sender_failed, and the next check may queue it again.
create function public.alert_message_approve(handle uuid,outcome text,payload jsonb) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare chosen text=$2; body jsonb=$3; ev public.alert_message_event; msg public.alert_message;
begin
  if (chosen is not null and chosen not in ('send','withheld','refuse'))
    or (chosen is null and body is not null) or (chosen='send' and body is null)
    or (chosen in ('withheld','refuse') and body is not null) then
    raise exception 'alert message outcome and payload do not fit' using errcode='22023';
  end if;
  -- The message row first, as queue locks them: no two callers wait on each other.
  select m.* into msg from public.alert_message m where m.id=(
    select e.message_id from public.alert_message_event e where e.handle=$1) for update;
  if not found then return; end if;
  select e.* into ev from public.alert_message_event e
    where e.handle=$1 and e.status='sending' and e.review_pending for update;
  if not found then return; end if;
  if chosen='withheld' and ev.kind<>'fired' then
    raise exception 'alert message outcome does not fit its event' using errcode='22023';
  end if;
  update public.alert_message_event e set review_pending=false where e.handle=$1;
  if ev.attempted_at<=clock_timestamp()-interval '10 seconds' or chosen is null then return; end if;
  if chosen='send' then
    update public.alert_message_event e set outcome='send',payload=body where e.handle=$1;
  elsif chosen='withheld' then
    update public.alert_message_event e set outcome='withheld' where e.handle=$1;
  else
    update public.alert_message_event e set status='failed',reason='no_longer_allowed' where e.handle=$1;
    -- A refused change means the earlier message may show what this person no longer
    -- may see: nothing more goes to it this period.
    if msg.sequence>0 then
      update public.alert_message m set withdrawn_at=coalesce(m.withdrawn_at,clock_timestamp()) where m.id=msg.id;
      update public.alert_message_event e set status='cancelled' where e.message_id=msg.id and e.status='pending';
    end if;
  end if;
end $$;
--> statement-breakpoint
revoke all on function public.alert_message_approve(uuid,text,jsonb) from public;
--> statement-breakpoint
grant execute on function public.alert_message_approve(uuid,text,jsonb) to api_rw;
--> statement-breakpoint
-- The lane's claim. It ends what can no longer be sent, then claims one due event.
create function public.alert_message_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare chosen public.alert_message_event; claim uuid=gen_random_uuid(); observed timestamptz=clock_timestamp();
begin
  if not pg_try_advisory_xact_lock(hashtextextended('alert_message',0)) then return null; end if;
  update public.alert_message_event e set status='failed',reason='sender_failed',review_pending=false,payload=null
    where e.status='sending' and e.attempted_at<observed-interval '1 minute';
  update public.alert_message_event e set status='failed',reason='recipient_unavailable'
    from public."user" u where u.id=e.recipient_user_id and e.status='pending' and u.banned;
  update public.alert_message_event e set status='failed',reason='channel_disabled'
    where e.status='pending' and not (coalesce((select coalesce(s.rule_channels->e.rule,to_jsonb(s.channels))
      from public.notification_setting s where s.user_id=e.recipient_user_id),'["inbox"]'::jsonb) ? e.channel);
  update public.alert_message_event e set status='failed',reason='recipient_unavailable'
    where e.status='pending' and e.state->>'personal_rule_id' is not null and not exists (
      select from public.personal_alert_rule p where p.id::text=e.state->>'personal_rule_id'
        and p.user_id=e.recipient_user_id and p.enabled and p.revision::text=e.state->>'rule_revision');
  update public.alert_message_event e set status='failed',reason='recipient_unavailable'
    where e.status='pending' and e.state->>'team_rule_id' is not null and not exists (
      select from public.team_alert_rule r where r.id::text=e.state->>'team_rule_id' and r.enabled
        and r.revision::text=e.state->>'rule_revision'
        and public.access_person(e.recipient_user_id)->'roles' ? r.role
        and not exists(select from public.team_alert_mute m where m.rule_id=r.id and m.user_id=e.recipient_user_id));
  update public.alert_message_event e set status='cancelled'
    where e.status='pending' and e.created_at<observed-interval '48 hours';
  -- Quiet hours count as they are set now, at send time: they hold a late scan back,
  -- and a message they held is due once they are turned off.
  update public.alert_message_event e set due_at=f.due_at
    from public.notification_setting s cross join lateral (select public.notification_due(
      row(s.user_id,s.channels,s.timezone,s.quiet_start,s.quiet_end,'off',s.digest_hour,s.rule_channels)::public.notification_setting,
      observed) as due_at) f
    where s.user_id=e.recipient_user_id and e.status='pending'
      and case when f.due_at>observed then e.due_at<>f.due_at else e.due_at>observed end;
  select e.* into chosen from public.alert_message_event e where e.status='pending' and e.due_at<=observed
    and not exists (select from public.alert_message_event o where o.message_id=e.message_id and o.status='sending')
    order by e.due_at,e.message_id,e.sequence for update skip locked limit 1;
  if not found then return null; end if;
  update public.alert_message_event e set status='sending',attempted_at=observed,handle=claim,review_pending=true,
    access_revision=(select a.revision from public.access_state a where a.id)
    where e.message_id=chosen.message_id and e.sequence=chosen.sequence;
  return jsonb_build_object('handle',claim);
end $$;
--> statement-breakpoint
revoke all on function public.alert_message_take() from public;
--> statement-breakpoint
grant execute on function public.alert_message_take() to sync_grant_consumer;
--> statement-breakpoint
-- What the lane may send, once. Every check that can end an event ends it here, so
-- an answer of send false needs no finish.
create function public.alert_message_release(handle uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare ev public.alert_message_event; msg public.alert_message; setting public.notification_setting;
  current_revision bigint; address text; metric_name text; rule_bytes bytea; rule_param text; ended text;
  observed timestamptz=clock_timestamp();
  refused constant jsonb='{"send":false}';
begin
  select a.revision into current_revision from public.access_state a where a.id for share;
  select m.* into msg from public.alert_message m where m.id=(
    select e.message_id from public.alert_message_event e where e.handle=$1) for share;
  if not found then return refused; end if;
  select e.* into ev from public.alert_message_event e where e.handle=$1 for update;
  if not found or ev.status<>'sending' or ev.released_at is not null then return refused; end if;
  if ev.attempted_at<=observed-interval '10 seconds' then
    update public.alert_message_event e set status='failed',reason='sender_failed',review_pending=false,payload=null where e.handle=$1;
    return refused;
  end if;
  if ev.review_pending then return null; end if;
  if ev.outcome is null then
    -- The api could not decide: waiting longer would only hold the lane.
    update public.alert_message_event e set status='failed',reason='sender_failed' where e.handle=$1;
    return refused;
  end if;
  -- Lock the definitions before settings so a concurrent pause or delete
  -- either precedes release or waits until this event has consumed authority.
  perform from public.personal_alert_rule p where p.id::text=ev.state->>'personal_rule_id' for share of p;
  perform from public.team_alert_rule r where r.id::text=ev.state->>'team_rule_id' for share of r;
  select s.* into setting from public.notification_setting s where s.user_id=ev.recipient_user_id for share of s;
  select u.email into address from public."user" u where u.id=ev.recipient_user_id and not u.banned;
  if address is null then
    ended='recipient_unavailable';
  elsif ev.access_revision is distinct from current_revision then
    ended='no_longer_allowed';
  elsif setting.user_id is null or not (coalesce(setting.rule_channels->ev.rule,to_jsonb(setting.channels)) ? ev.channel) then
    ended='channel_disabled';
  elsif (ev.state->>'personal_rule_id' is not null and not exists (
      select from public.personal_alert_rule p where p.id::text=ev.state->>'personal_rule_id'
        and p.user_id=ev.recipient_user_id and p.enabled and p.revision::text=ev.state->>'rule_revision'))
    or (ev.state->>'team_rule_id' is not null and not exists (
      select from public.team_alert_rule r where r.id::text=ev.state->>'team_rule_id' and r.enabled
        and r.revision::text=ev.state->>'rule_revision'
        and public.access_person(ev.recipient_user_id)->'roles' ? r.role
        and not exists(select from public.team_alert_mute m where m.rule_id=r.id and m.user_id=ev.recipient_user_id))) then
    ended='recipient_unavailable';
  -- A change belongs to the thread it was queued for, and only there.
  elsif ev.kind='changed' and ((ev.channel='slack' and msg.slack_ts is null)
      or msg.state->'metric' is distinct from ev.state->'metric'
      or msg.state->'severity' is distinct from ev.state->'severity') then
    ended='invalid';
  end if;
  if ended is null then
    setting.digest='off';
    if public.notification_due(setting,observed)<>observed then ended='recipient_unavailable'; end if;
  end if;
  -- A newer catalog generation or source: a project rule's first message says only that
  -- the alert fired. A personal or team rule says nothing: that line alone tells a person
  -- nobody decided on that the limit was crossed (docs/decisions/team_alerts.md).
  if ended is null and not exists (
      select from (select p.id from public.catalog_sync p where p.status='passed'
        order by p.started_at desc,p.id desc limit 1) c
      join public.catalog_node n on n.id='metric:'||(ev.state->>'metric') and n.kind='metric'
      join public.catalog_node d on d.id='dataset:'||n.dataset and d.kind='dataset'
      where c.id::text=ev.state->>'catalog_sync_id'
        and d.attrs->>'semantic_source_digest'=ev.state->>'semantic_source_digest') then
    if ev.kind='changed' or ev.state->>'personal_rule_id' is not null or ev.state->>'team_rule_id' is not null then
      ended='recipient_unavailable';
    elsif ev.outcome='send' then
      update public.alert_message_event e set outcome='withheld',payload=null where e.handle=$1;
      ev.outcome='withheld';
      ev.payload=null;
    end if;
  end if;
  if ended is not null then
    update public.alert_message_event e set status='failed',reason=ended,review_pending=false,payload=null where e.handle=$1;
    return refused;
  end if;
  update public.alert_message_event e set released_at=observed where e.handle=$1;
  metric_name=ev.state->>'metric';
  -- The alert's address. A withheld message has only the metric's: a rule's name can say
  -- what it watches, and the metric's page is where its reader can ask for access.
  -- Every byte of the name that could end a query value is percent-encoded. The lane
  -- checks and encodes it again.
  rule_bytes=convert_to(msg.rule,'UTF8');
  select string_agg(case when b between 48 and 57 or b between 65 and 90 or b between 97 and 122 or b in (45,46,95,126)
      then chr(b) else '%'||upper(lpad(to_hex(b),2,'0')) end,'' order by i) into rule_param
    from (select i,get_byte(rule_bytes,i) as b from generate_series(0,octet_length(rule_bytes)-1) i) each_byte;
  return jsonb_build_object('send',true,'channel',ev.channel,'kind',ev.kind,'outcome',ev.outcome,'email',address,
    'link',case when ev.outcome<>'withheld' then '/settings/alerts?alert='||rule_param
      ||'&period='||to_char(msg.period::timestamp,'YYYY-MM-DD') end,
    'metric_link',case when metric_name ~ '^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$'
      then '/catalog/metrics/'||split_part(metric_name,'.',1)||'/'||split_part(metric_name,'.',2) end,
    'payload',case when ev.outcome='send' then ev.payload end,
    'slack_channel',case when ev.channel='slack' and ev.kind='changed' then msg.slack_channel end,
    'slack_ts',case when ev.channel='slack' and ev.kind='changed' then msg.slack_ts end);
end $$;
--> statement-breakpoint
revoke all on function public.alert_message_release(uuid) from public;
--> statement-breakpoint
grant execute on function public.alert_message_release(uuid) to sync_grant_consumer;
--> statement-breakpoint
-- The lane's result, which ends the event and with it the rendered text. Nothing can have
-- been delivered before its release. A reference that does not fit its column is dropped,
-- never refused.
create function public.alert_message_finish(handle uuid,result text,reference jsonb) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare ev public.alert_message_event; answer jsonb; slack_fits boolean; email_fits boolean;
begin
  if result is null or result not in ('ok','invalid','address','network','timeout','too_large','redirect','http',
      'callback','slack_user_not_found','provider_refused','channel_disabled','sender_failed') then
    raise exception 'alert message result is not one the lane sends' using errcode='22023';
  end if;
  answer=case when jsonb_typeof(reference)='object' then reference else '{}'::jsonb end;
  perform from public.alert_message m where m.id=(
    select e.message_id from public.alert_message_event e where e.handle=$1) for update;
  select e.* into ev from public.alert_message_event e where e.handle=$1 and e.status='sending' for update;
  if not found then return; end if;
  if result='ok' and ev.released_at is null then
    raise exception 'an alert message cannot be sent before its release' using errcode='22023';
  end if;
  update public.alert_message_event e set status=case when result='ok' then 'done' else 'failed' end,
    reason=result,review_pending=false,payload=null where e.handle=$1;
  slack_fits=ev.channel='slack' and ev.kind='fired'
    and jsonb_typeof(answer->'channel')='string' and jsonb_typeof(answer->'ts')='string'
    and answer->>'channel' ~ '^[DCG][A-Z0-9]{2,20}$' and answer->>'ts' ~ '^[0-9]{10}\.[0-9]{6}$';
  email_fits=ev.channel='email'
    and jsonb_typeof(answer->'email_id')='string' and answer->>'email_id' ~ '^[A-Za-z0-9-]{1,64}$';
  if result<>'ok' then return; end if;
  -- A first message starts a thread of its own. Without a reference that fits, the thread
  -- before it must not take the replies meant for this one.
  update public.alert_message m set
    slack_channel=case when ev.kind<>'fired' then m.slack_channel when slack_fits then answer->>'channel' end,
    slack_ts=case when ev.kind<>'fired' then m.slack_ts when slack_fits then answer->>'ts' end,
    email_id=case when email_fits then answer->>'email_id' else m.email_id end,
    state=case when ev.sequence>m.sequence then ev.state else m.state end,
    sequence=case when ev.sequence>m.sequence then ev.sequence else m.sequence end
    where m.id=ev.message_id;
end $$;
--> statement-breakpoint
revoke all on function public.alert_message_finish(uuid,text,jsonb) from public;
--> statement-breakpoint
grant execute on function public.alert_message_finish(uuid,text,jsonb) to sync_grant_consumer;
--> statement-breakpoint
-- Reconciliation also ends and expires alert messages; the rest is as 0055 wrote it.
create or replace function public.delivery_reconcile(expected_project text, expected_digest text) returns integer
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare deployed public.delivery_configuration; observed timestamptz; affected integer; total integer; messages integer; expired integer;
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
  return total+affected+messages+expired;
end $$;
