-- At most so many emails and Slack messages of an alert a day, week or month. A pure
-- check, not a security definer: every role that writes a rule must run it, so api_rw may.
create function public.alert_max_messages_valid(max_messages jsonb) returns boolean
language sql immutable parallel safe set search_path=pg_catalog as $$
  select coalesce(case when jsonb_typeof(max_messages)='object' then
    jsonb_typeof(max_messages->'count')='number' and max_messages->>'count' ~ '^([1-9][0-9]?|100)$'
      and jsonb_typeof(max_messages->'per')='string' and max_messages->>'per' in ('day','week','month')
      and (max_messages - array['count','per'])='{}'::jsonb end,false)
$$;
revoke all on function public.alert_max_messages_valid(jsonb) from public;
grant execute on function public.alert_max_messages_valid(jsonb) to api_rw;
--> statement-breakpoint
ALTER TABLE "alert_channel_event" DROP CONSTRAINT "alert_channel_event_reason";--> statement-breakpoint
ALTER TABLE "alert_message_event" DROP CONSTRAINT "alert_message_event_reason";--> statement-breakpoint
ALTER TABLE "alert_channel_event" ADD COLUMN "last_line" text;--> statement-breakpoint
ALTER TABLE "alert_message_event" ADD COLUMN "last_line" text;--> statement-breakpoint
ALTER TABLE "personal_alert_rule" ADD COLUMN "max_messages" jsonb;--> statement-breakpoint
ALTER TABLE "team_alert_rule" ADD COLUMN "max_messages" jsonb;--> statement-breakpoint
ALTER TABLE "alert_channel_event" ADD CONSTRAINT "alert_channel_event_last_line" CHECK ("alert_channel_event"."last_line" is null or "alert_channel_event"."last_line" in ('within','extra'));--> statement-breakpoint
ALTER TABLE "alert_channel_event" ADD CONSTRAINT "alert_channel_event_reason" CHECK ("alert_channel_event"."reason" is null or "alert_channel_event"."reason" in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','channel_disabled','expired','sender_failed','superseded','not_reviewed','no_longer_allowed','slack_channel_unlisted','slack_channel_missing','slack_channel_not_member','slack_channel_archived','slack_channel_shared','slack_channel_unchecked','slack_rights_missing','slack_token_refused','slack_refused','slack_busy','message_limit'));--> statement-breakpoint
ALTER TABLE "alert_message_event" ADD CONSTRAINT "alert_message_event_last_line" CHECK ("alert_message_event"."last_line" is null or "alert_message_event"."last_line" in ('within','extra'));--> statement-breakpoint
ALTER TABLE "alert_message_event" ADD CONSTRAINT "alert_message_event_reason" CHECK ("alert_message_event"."reason" is null or "alert_message_event"."reason" in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','slack_user_not_found','provider_refused','channel_disabled','recipient_unavailable','sender_failed','no_longer_allowed','slack_user_changed','message_limit'));--> statement-breakpoint
ALTER TABLE "personal_alert_rule" ADD CONSTRAINT "personal_alert_rule_max_messages" CHECK ("personal_alert_rule"."max_messages" is null or public.alert_max_messages_valid("personal_alert_rule"."max_messages"));--> statement-breakpoint
ALTER TABLE "team_alert_rule" ADD CONSTRAINT "team_alert_rule_max_messages" CHECK ("team_alert_rule"."max_messages" is null or public.alert_max_messages_valid("team_alert_rule"."max_messages"));
--> statement-breakpoint
-- 0075 grants api_rw insert on named columns only. The limit of a personal alert is set with
-- it and changed by the function below, so there is no update grant.
grant insert (max_messages) on public.personal_alert_rule to api_rw;
--> statement-breakpoint
-- A team alert's history and revision count its limit.
create or replace function public.team_alert_snapshot(rule public.team_alert_rule) returns jsonb
language sql immutable set search_path=pg_catalog,public as $$
  select jsonb_build_object('label',rule.label,'metric',rule.metric,'condition',rule.condition,'grain',rule.grain,'severity',rule.severity,
    'filters',rule.filters,'by',rule.breakdown,'max_messages',rule.max_messages,'enabled',rule.enabled)
$$;
--> statement-breakpoint
-- As 0143 wrote it, with the limit.
create or replace function public.team_alert_apply(person_id text,session_id text,channel text,client text,request uuid,change jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare team text=change->>'role'; operation text=change->>'kind'; prior public.team_alert_rule; result public.team_alert_rule;
begin
  -- Access first, then editor set, rule, settings. Delivery takes the same order.
  perform from public.access_state where id for share;
  perform from public.team_alert_editor_set where role=team for update;
  if channel not in ('browser','api','cli','mcp') or not ((exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned and s.impersonated_by is null)
    and not exists(select from public.access_impersonation where target_session_id=session_id))
    or (channel='mcp' and session_id is null and public.connector_grant_live(person_id,client))) then
    raise exception 'Original live session required' using errcode='42501',constraint='team_alert_person_required'; end if;
  if not coalesce(public.access_person(person_id)->'roles' ? team,false) then
    raise exception 'Unavailable' using errcode='42501',constraint='team_alert_member_required'; end if;
  if not exists(select from public.team_alert_editor where role=team and user_id=person_id) then
    raise exception 'Editor required' using errcode='42501',constraint='team_alert_editor_required'; end if;
  if operation='create' then
    insert into public.team_alert_rule(role,label,metric,condition,grain,severity,filters,breakdown,max_messages,created_by,updated_by)
      values(team,change->>'label',change->>'metric',change->'when',change->>'grain',change->>'severity',coalesce(change->'filters','[]'::jsonb),change->>'by',
        nullif(change->'max_messages','null'::jsonb),person_id,person_id) returning * into result;
  else
    select * into prior from public.team_alert_rule where id=(change->>'id')::uuid and role=team for update;
    if not found then raise no_data_found; end if;
    if change->>'revision' is distinct from prior.revision::text then
      raise exception 'Revision changed' using errcode='23514',constraint='team_alert_rule_revision',detail=prior.revision::text; end if;
    if operation='delete' then
      delete from public.team_alert_rule where id=prior.id;
    elsif operation in ('update','pause','resume') then
      update public.team_alert_rule set label=coalesce(change->>'label',label),condition=coalesce(change->'when',condition),
        grain=coalesce(change->>'grain',grain),severity=coalesce(change->>'severity',severity),
        filters=coalesce(change->'filters',filters),breakdown=case when change ? 'by' then change->>'by' else breakdown end,
        max_messages=case when change ? 'max_messages' then nullif(change->'max_messages','null'::jsonb) else max_messages end,
        enabled=case operation when 'pause' then false when 'resume' then true else coalesce((change->>'enabled')::boolean,enabled) end,
        updated_by=person_id,updated_at=clock_timestamp() where id=prior.id returning * into result;
      operation=public.team_alert_action(public.team_alert_snapshot(prior),public.team_alert_snapshot(result));
      if operation='none' then raise exception 'Nothing changed' using errcode='23514',constraint='team_alert_no_change'; end if;
    else raise invalid_parameter_value; end if;
  end if;
  insert into public.team_alert_change(rule_id,role,actor,action,"before","after")
    values(coalesce(result.id,prior.id),team,person_id,operation,
      case when prior.id is not null then public.team_alert_snapshot(prior) end,
      case when result.id is not null then public.team_alert_snapshot(result) end);
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,resource_kind,resource_id,decision,status,"before","after")
    values('person',person_id,array(select jsonb_array_elements_text(public.access_person(person_id)->'roles')),channel,client,session_id,request,
      'team_alert_'||operation,'team_alert',coalesce(result.id,prior.id)::text,'allow','ok',
      jsonb_build_object('role',team),jsonb_build_object('role',team));
  -- The request's one decision row commits with the change, so a failed audit rolls the change back.
  -- Its reason is the derived action, so a pause sent as an update reads 'pause'.
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,resource_kind,resource_id,decision,status,reason)
    values('person',person_id,array(select jsonb_array_elements_text(public.access_person(person_id)->'roles')),channel,client,session_id,request,
      'team_alert_decision','team_alert',coalesce(change->>'id',team),'allow','ok',operation);
  return case when result.id is null then to_jsonb(prior) else to_jsonb(result) end;
end $$;
--> statement-breakpoint
-- What a message's state says of it: the alert's limit, and the day the project's weeks
-- start, as for a weekly alert's periods. A state from before this migration has no key.
create function public.alert_message_limit_valid(message_limit jsonb) returns boolean
language sql immutable parallel safe set search_path=pg_catalog,pg_temp as $$
  select message_limit is null or message_limit='null'::jsonb or coalesce(
    jsonb_typeof(message_limit)='object' and jsonb_typeof(message_limit->'week_starts')='string'
      and message_limit->>'week_starts' in ('monday','tuesday','wednesday','thursday','friday','saturday','sunday')
      and public.alert_max_messages_valid(case when jsonb_typeof(message_limit)='object' then message_limit-'week_starts'::text end),false)
$$;
revoke all on function public.alert_message_limit_valid(jsonb) from public;
--> statement-breakpoint
-- When the calendar day, week or month of a limit began, in one timezone.
create function public.alert_limit_start(message_limit jsonb,zone_name text,moment timestamptz) returns timestamptz
language sql stable parallel safe set search_path=pg_catalog,pg_temp as $$
  select case message_limit->>'per' when 'day' then date_trunc('day',w.here) when 'month' then date_trunc('month',w.here)
      else date_trunc('week',w.here-w.shift)+w.shift end at time zone zone_name
    from (select moment at time zone zone_name as here,make_interval(days=>array_position(
      array['monday','tuesday','wednesday','thursday','friday','saturday','sunday'],message_limit->>'week_starts')-1) as shift) w
$$;
revoke all on function public.alert_limit_start(jsonb,text,timestamptz) from public;
--> statement-breakpoint
-- The owner changes nothing but the limit of their alert. Its revision stays, so what it told
-- stays told and no check is asked for. A message that still waits follows the new limit, and
-- the queue reads the rule under the same lock. False when the alert is not this person's.
create function public.alert_personal_limit(owner_id text,target uuid,new_limit jsonb,week_starts text) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare waiting jsonb;
begin
  update public.personal_alert_rule r set max_messages=new_limit where r.id=target and r.user_id=owner_id;
  if not found then return false; end if;
  waiting=coalesce(new_limit||jsonb_build_object('week_starts',week_starts),'null'::jsonb);
  if not public.alert_message_limit_valid(waiting) then
    raise exception 'alert message limit does not fit' using errcode='22023';
  end if;
  update public.alert_message_event e set state=e.state||jsonb_build_object('message_limit',waiting)
    where e.recipient_user_id=owner_id and e.rule='personal_'||replace(target::text,'-','') and e.status='pending';
  perform pg_notify('notification_delivery','');
  return true;
end $$;
--> statement-breakpoint
revoke all on function public.alert_personal_limit(text,uuid,jsonb,text) from public;
--> statement-breakpoint
grant execute on function public.alert_personal_limit(text,uuid,jsonb,text) to api_rw;
--> statement-breakpoint
-- As 0144 wrote it, with the limit in the state and what it held back queued again.
create or replace function public.alert_message_queue(check_id uuid,recipient text,rule_name text,target_period date,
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
  queued uuid[]; item uuid; channel_name text; msg public.alert_message; told jsonb; fresh boolean; gained boolean; left_once boolean; held boolean;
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
  if not (current_state ?& state_keys) or (current_state - state_keys - 'message_limit'::text)<>'{}'::jsonb
    or not public.alert_message_limit_valid(current_state->'message_limit')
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
  -- The limit a message carries is the rule's own. A call that says another one fails, so
  -- that no message goes out, or is held back, under a limit nobody set. A limit changed
  -- while the check ran fails it too, and its next try reads the new one.
  if (personal_id is not null or team_id is not null) and (
      select r.max_messages from public.personal_alert_rule r where r.id=personal_id
      union all select r.max_messages from public.team_alert_rule r where r.id=team_id)
      is distinct from nullif(current_state->'message_limit','null'::jsonb)-'week_starts'::text then
    raise exception 'alert message limit does not fit its rule' using errcode='22023';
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
    -- The newest one was held back by the alert's limit: it was new then, and is still untold.
    held=coalesce((select e.reason='message_limit' from public.alert_message_event e where e.message_id=msg.id
      and e.state->'metric'=current_state->'metric' and e.state->'severity'=current_state->'severity'
      order by e.sequence desc limit 1),false);
    -- Only the first 500 ranked values are stored. Past that, now or in an earlier
    -- message, a new rank can look like a new value: it counts only with a new inbox row.
    gained=fresh and (cardinality(queued)>0 or held or (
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
      continue when created>0 or not follow;
    elsif not gained then
      continue;
    -- One more email per person, rule and the local day it is due. The unique index
    -- decides among those queued; quiet hours can move one to another day than its own.
    elsif channel_name<>'email' or not exists (select from public.alert_message_event e
      where e.recipient_user_id=recipient and e.rule=rule_name and e.channel='email' and e.kind='changed'
        and (e.released_at at time zone setting.timezone)::date=(due at time zone setting.timezone)::date) then
      insert into public.alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,due_at,state,email_day)
        values(msg.id,next_sequence,recipient,channel_name,rule_name,'changed',due,current_state,
          case when channel_name='email' then (due at time zone setting.timezone)::date end)
        on conflict do nothing;
      get diagnostics created=row_count;
    end if;
    -- The last message of a limit says that Metrics Book shows what comes after it. So what
    -- this rule keeps out of a limited alert's emails is in the inbox, and so is what comes up
    -- while the last message is being sent, also for a person who left the inbox out.
    if created=0 and jsonb_typeof(current_state->'message_limit') is not distinct from 'object' then
      update public.notification n set inbox_visible=true where n.id=any(queued) and n.recipient_user_id=recipient and not n.inbox_visible;
    end if;
    if created>0 then
      events=events||jsonb_build_array(jsonb_build_object('channel',channel_name,'kind','changed','sequence',next_sequence));
    end if;
  end loop;
  perform pg_notify('notification_delivery','');
  return jsonb_build_object('digest',false,'events',events);
end $$;
--> statement-breakpoint
-- As 0144 wrote it, with the alert's limit. It is counted here, under the lock of every
-- claim and in the window the message would go out in, so no two checks and no quiet hours
-- can pass it. `last` says that the claimed message tells the person it is the last one, and
-- `last_line` keeps that: 'within' the limit, or the one 'extra' over it.
create or replace function public.alert_message_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare chosen public.alert_message_event; claim uuid=gen_random_uuid(); observed timestamptz=clock_timestamp();
  allowed jsonb; used integer; said boolean; extra boolean; line text;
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
  loop
    -- An alert with a limit sends one message at a time to a person on a channel: whether
    -- the one before it counts is known only when it has ended.
    select e.* into chosen from public.alert_message_event e where e.status='pending' and e.due_at<=observed
      and not exists (select from public.alert_message_event o where o.message_id=e.message_id and o.status='sending')
      and not (jsonb_typeof(e.state->'message_limit') is not distinct from 'object' and exists (
        select from public.alert_message m join public.alert_message_event o on o.message_id=m.id
          where m.recipient_user_id=e.recipient_user_id and m.channel=e.channel and m.rule=e.rule and o.status='sending'))
      order by e.due_at,e.message_id,e.sequence for update skip locked limit 1;
    if not found then return null; end if;
    allowed=nullif(chosen.state->'message_limit','null'::jsonb);
    line=null;
    exit when allowed is null;
    -- What was sent in this window, or may have been, over every period of the alert. A
    -- reason listed here proves that nothing was posted. A reset starts the count over.
    select count(*),
      coalesce((array_agg(e.status='done' and e.last_line is not null
        and e.state->'message_limit'->'per'=allowed->'per' order by e.attempted_at desc))[1],false),
      coalesce((array_agg(e.last_line='extra'
        and e.state->'message_limit'->'per'=allowed->'per' order by e.attempted_at desc))[1],false)
      into used,said,extra from public.alert_message m join public.alert_message_event e on e.message_id=m.id
      where m.recipient_user_id=chosen.recipient_user_id and m.channel=chosen.channel and m.rule=chosen.rule
        and e.released_at is not null and coalesce(e.reason,'') not in ('address','channel_disabled',
          'slack_user_not_found','slack_user_changed','provider_refused')
        and e.attempted_at>=greatest(
          public.alert_limit_start(allowed,coalesce((select s.timezone from public.notification_setting s
            where s.user_id=chosen.recipient_user_id),'UTC'),observed),
          (select p.reset_at from public.personal_alert_rule p where p.id::text=chosen.state->>'personal_rule_id'),
          (select r.reset_at from public.team_alert_rule r where r.id::text=chosen.state->>'team_rule_id'));
    -- The last message the limit allows says that it is the last. When none that said so is
    -- known to have arrived, as after a limit that was lowered or a send without an answer,
    -- one more goes out to say it, and never two in a row. Only the newest message decides,
    -- and only for a limit of its own kind: "the last today" does not tell that the week is
    -- used up, and a message without the line after it told that more come.
    line=case when used+1=(allowed->>'count')::integer then 'within'
      when used>=(allowed->>'count')::integer and not said and not extra then 'extra' end;
    exit when used<(allowed->>'count')::integer or line is not null;
    -- Never released, so it told nobody, and a check in a later window queues it again. One
    -- such event a message is enough: a check every hour must not add one every hour.
    update public.alert_message_event e set status='failed',reason='message_limit',last_line=null
      where e.message_id=chosen.message_id and e.sequence=chosen.sequence;
    delete from public.alert_message_event e where e.message_id=chosen.message_id and e.sequence<chosen.sequence
      and e.status='failed' and e.reason='message_limit' and e.state->'metric'=chosen.state->'metric'
      and e.state->'severity'=chosen.state->'severity';
    -- The inbox is where a held-back alert is seen, so it is there, unread, also for a person
    -- who left the inbox out of this alert's channels.
    update public.notification n set inbox_visible=true from public.alert_message m
      where m.id=chosen.message_id and n.recipient_user_id=m.recipient_user_id and n.rule=m.rule and n.period=m.period
        and n.kind='alert' and n.metric=chosen.state->>'metric' and n.severity=chosen.state->>'severity' and not n.inbox_visible;
  end loop;
  update public.alert_message_event e set status='sending',attempted_at=observed,handle=claim,review_pending=true,last_line=line,
    access_revision=(select a.revision from public.access_state a where a.id)
    where e.message_id=chosen.message_id and e.sequence=chosen.sequence;
  return jsonb_strip_nulls(jsonb_build_object('handle',claim,'last',case when line is not null then allowed->>'per' end));
end $$;
--> statement-breakpoint
-- After these reasons nothing can have reached Slack: the values count as untold, and the
-- message uses up none of a limit. The one list for both.
create function public.alert_channel_unsent(why text) returns boolean
language sql immutable parallel safe set search_path=pg_catalog,pg_temp as $$
  select coalesce(why in ('invalid','address','channel_disabled','slack_channel_unlisted','slack_channel_missing',
    'slack_channel_not_member','slack_channel_archived','slack_channel_shared','slack_channel_unchecked',
    'slack_rights_missing','slack_token_refused','slack_refused','slack_busy'),false)
$$;
revoke all on function public.alert_channel_unsent(text) from public;
--> statement-breakpoint
-- As 0148 wrote it, with its list of reasons in alert_channel_unsent.
create or replace function public.alert_channel_told(channel_name text,rule_name text,target_period date,current_state jsonb) returns jsonb
language sql stable security definer set search_path=pg_catalog,pg_temp as $$
  select coalesce(jsonb_agg(distinct v->'group'),'[]'::jsonb)
    from public.alert_channel_event e cross join lateral jsonb_array_elements(e.state->'over') v
    where (e.channel,e.rule,e.period)=(channel_name,rule_name,target_period) and e.released_at is not null
      and not public.alert_channel_unsent(e.reason)
      and e.state->'metric'=current_state->'metric' and e.state->'severity'=current_state->'severity';
$$;
--> statement-breakpoint
-- As 0148 wrote it, with the limit in the state and what it held back queued again.
create or replace function public.alert_channel_queue(check_id uuid,channel_name text,rule_name text,target_period date,current_state jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  state_keys constant text[]=array['metric','severity','format','withheld','over_count','over','unmasked_tags',
    'catalog_sync_id','semantic_source_digest','personal_rule_id','team_rule_id','rule_revision'];
  check_datasets text[]; metric_name text; open_event public.alert_channel_event; first_event public.alert_channel_event;
  same boolean; held boolean; told jsonb; next_sequence integer;
begin
  select c.datasets into check_datasets from public.alert_check c
    where c.id=check_id and c.status='pending' and c.personal_rule_id is null and c.team_rule_id is null;
  if not found then raise insufficient_privilege; end if;
  if channel_name is null or channel_name !~ '^[a-z][a-z0-9_]{0,39}$' or rule_name is null or rule_name !~ '^[a-z][a-z0-9_]{0,249}$'
    or target_period is null or jsonb_typeof(current_state) is distinct from 'object' then
    raise exception 'alert channel arguments do not fit' using errcode='22023';
  end if;
  -- A channel's state always shows its values and never a value behind a policy tag.
  if not (current_state ?& state_keys) or (current_state - state_keys - 'message_limit'::text)<>'{}'::jsonb
    or not public.alert_message_limit_valid(current_state->'message_limit')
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
  -- The newest one was held back by the alert's limit: it was new then, and is still untold.
  held=coalesce((select e.reason='message_limit' from public.alert_channel_event e
    where (e.channel,e.rule,e.period)=(channel_name,rule_name,target_period)
      and e.state->'metric'=current_state->'metric' and e.state->'severity'=current_state->'severity'
    order by e.sequence desc limit 1),false);
  -- Only the first 500 ranked values are stored: past that a new rank can look like a new value.
  if told<>'[]'::jsonb and not held and ((current_state->>'over_count')::numeric>jsonb_array_length(current_state->'over')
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
-- As 0148 wrote it, with the alert's limit, counted as alert_message_take counts it.
create or replace function public.alert_channel_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare chosen public.alert_channel_event; lost record; claim uuid=gen_random_uuid(); observed timestamptz=clock_timestamp();
  allowed jsonb; used integer; said boolean; extra boolean; line text;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('alert_channel_event',0)) then return null; end if;
  for lost in select e.handle,case when e.released_at is null then 'not_reviewed' else 'sender_failed' end as reason
    from public.alert_channel_event e where e.status='sending' and e.attempted_at<observed-interval '1 minute'
    order by e.attempted_at for update skip locked
  loop
    perform public.alert_channel_end(lost.handle,lost.reason);
  end loop;
  loop
    -- What waited two days is ended by reconciliation. An alert with a limit sends one
    -- message at a time to a channel, as to a person.
    select e.* into chosen from public.alert_channel_event e
      where e.status='pending' and e.created_at>=observed-interval '48 hours'
        and (e.not_before is null or e.not_before<=observed)
        and not (jsonb_typeof(e.state->'message_limit') is not distinct from 'object' and exists (
          select from public.alert_channel_event o where o.channel=e.channel and o.rule=e.rule and o.status='sending'))
      order by e.created_at,e.channel,e.rule,e.period for update skip locked limit 1;
    if not found then return null; end if;
    allowed=nullif(chosen.state->'message_limit','null'::jsonb);
    line=null;
    exit when allowed is null;
    -- What was sent in this window, or may have been, over every period of the alert. It
    -- counts exactly when alert_channel_told counts its values as told, so a message that is
    -- tried again is counted afresh. A channel has no timezone, so its windows are UTC's.
    select count(*),
      coalesce((array_agg(e.status='done' and e.last_line is not null
        and e.state->'message_limit'->'per'=allowed->'per' order by e.attempted_at desc))[1],false),
      coalesce((array_agg(e.last_line='extra'
        and e.state->'message_limit'->'per'=allowed->'per' order by e.attempted_at desc))[1],false)
      into used,said,extra from public.alert_channel_event e
      where e.channel=chosen.channel and e.rule=chosen.rule and e.released_at is not null
        and not public.alert_channel_unsent(e.reason)
        and e.attempted_at>=public.alert_limit_start(allowed,'UTC',observed);
    -- The last one says that it is the last, or one more does, as for a person.
    line=case when used+1=(allowed->>'count')::integer then 'within'
      when used>=(allowed->>'count')::integer and not said and not extra then 'extra' end;
    exit when used<(allowed->>'count')::integer or line is not null;
    -- Final, also for one that was tried before: a later check queues its values again.
    update public.alert_channel_event e set status='failed',reason='message_limit',not_before=null,last_line=null
      where (e.channel,e.rule,e.period,e.sequence)=(chosen.channel,chosen.rule,chosen.period,chosen.sequence);
    delete from public.alert_channel_event e where (e.channel,e.rule,e.period)=(chosen.channel,chosen.rule,chosen.period)
      and e.sequence<chosen.sequence and e.status='failed' and e.reason='message_limit'
      and e.state->'metric'=chosen.state->'metric' and e.state->'severity'=chosen.state->'severity';
    -- The alert's own limit is no failure, and the channel was told of it. When nobody knows
    -- whether it was, the admins hear that a message was held back.
    if not said then
      perform public.alert_channel_notice(chosen.channel,chosen.rule,chosen.state->>'metric','message_limit');
    end if;
  end loop;
  update public.alert_channel_event e set status='sending',not_before=null,attempted_at=observed,handle=claim,review_pending=true,last_line=line,
    access_revision=(select a.revision from public.access_state a where a.id)
    where (e.channel,e.rule,e.period,e.sequence)=(chosen.channel,chosen.rule,chosen.period,chosen.sequence);
  return jsonb_strip_nulls(jsonb_build_object('handle',claim,'last',case when line is not null then allowed->>'per' end));
end $$;
