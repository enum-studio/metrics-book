-- A reply in a Slack thread went to the conversation of the first message, whoever the
-- person's sign-in address finds in Slack by then. The Slack account is now stored with
-- the conversation, and the lane looks the address up again before each reply.
ALTER TABLE "alert_message" DROP CONSTRAINT "alert_message_slack_reference";--> statement-breakpoint
ALTER TABLE "alert_message_event" DROP CONSTRAINT "alert_message_event_reason";--> statement-breakpoint
ALTER TABLE "alert_message" ADD COLUMN "slack_user" text;--> statement-breakpoint
-- Nobody stored whose conversation an earlier message is in, so it takes no more replies:
-- the next new value starts a new first message.
update public.alert_message set slack_channel=null,slack_ts=null where slack_ts is not null;--> statement-breakpoint
-- One beside a first message being sent stays: its release refuses it.
update public.alert_message_event e set kind='fired' where e.channel='slack' and e.kind='changed' and e.status='pending'
  and not exists (select from public.alert_message_event o where o.message_id=e.message_id and o.kind='fired' and o.status='sending');--> statement-breakpoint
ALTER TABLE "alert_message" ADD CONSTRAINT "alert_message_slack_reference" CHECK (("alert_message"."slack_channel" is null) = ("alert_message"."slack_ts" is null) and ("alert_message"."slack_user" is null) = ("alert_message"."slack_ts" is null) and ("alert_message"."slack_user" is null or "alert_message"."slack_user" ~ '^[UW][A-Z0-9]{2,63}$') and ("alert_message"."slack_channel" is null or ("alert_message"."channel"='slack' and "alert_message"."slack_channel" ~ '^[DCG][A-Z0-9]{2,20}$' and "alert_message"."slack_ts" ~ '^[0-9]{10}\.[0-9]{6}$')));--> statement-breakpoint
ALTER TABLE "alert_message_event" ADD CONSTRAINT "alert_message_event_reason" CHECK ("alert_message_event"."reason" is null or "alert_message_event"."reason" in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','slack_user_not_found','provider_refused','channel_disabled','recipient_unavailable','sender_failed','no_longer_allowed','slack_user_changed'));
--> statement-breakpoint
-- As 0144 wrote it, with the conversation and its account under one new name: a lane from
-- before this migration does not find the old ones, and sends no reply.
create or replace function public.alert_message_release(handle uuid) returns jsonb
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
    'slack_thread',case when ev.channel='slack' and ev.kind='changed' then
      jsonb_build_object('channel',msg.slack_channel,'ts',msg.slack_ts,'user',msg.slack_user) end);
end $$;
--> statement-breakpoint
-- As 0144 wrote it, with the account stored, and a conversation that is no longer the
-- person's let go.
create or replace function public.alert_message_finish(handle uuid,result text,reference jsonb) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare ev public.alert_message_event; answer jsonb; slack_fits boolean; email_fits boolean;
begin
  if result is null or result not in ('ok','invalid','address','network','timeout','too_large','redirect','http',
      'callback','slack_user_not_found','provider_refused','channel_disabled','sender_failed','slack_user_changed') then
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
  -- The address now finds another Slack account. The conversation with the earlier one
  -- gets nothing more: what waits, and each later value, starts a new first message.
  if result='slack_user_changed' then
    if ev.channel<>'slack' or ev.kind<>'changed' then
      raise exception 'alert message result does not fit its event' using errcode='22023';
    end if;
    update public.alert_message m set slack_channel=null,slack_ts=null,slack_user=null where m.id=ev.message_id;
    update public.alert_message_event e set kind='fired' where e.message_id=ev.message_id and e.status='pending';
    return;
  end if;
  slack_fits=ev.channel='slack' and ev.kind='fired'
    and jsonb_typeof(answer->'channel')='string' and jsonb_typeof(answer->'ts')='string'
    and jsonb_typeof(answer->'user')='string' and answer->>'user' ~ '^[UW][A-Z0-9]{2,63}$'
    and answer->>'channel' ~ '^[DCG][A-Z0-9]{2,20}$' and answer->>'ts' ~ '^[0-9]{10}\.[0-9]{6}$';
  email_fits=ev.channel='email'
    and jsonb_typeof(answer->'email_id')='string' and answer->>'email_id' ~ '^[A-Za-z0-9-]{1,64}$';
  if result<>'ok' then return; end if;
  -- A first message starts a thread of its own. Without a reference that fits, the thread
  -- before it must not take the replies meant for this one.
  update public.alert_message m set
    slack_channel=case when ev.kind<>'fired' then m.slack_channel when slack_fits then answer->>'channel' end,
    slack_ts=case when ev.kind<>'fired' then m.slack_ts when slack_fits then answer->>'ts' end,
    slack_user=case when ev.kind<>'fired' then m.slack_user when slack_fits then answer->>'user' end,
    email_id=case when email_fits then answer->>'email_id' else m.email_id end,
    state=case when ev.sequence>m.sequence then ev.state else m.state end,
    sequence=case when ev.sequence>m.sequence then ev.sequence else m.sequence end
    where m.id=ev.message_id;
end $$;
