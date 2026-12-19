ALTER TABLE "personal_alert_rule" ADD COLUMN "reset_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "team_alert_rule" ADD COLUMN "reset_at" timestamp with time zone;--> statement-breakpoint
-- A reset makes one personal or team alert start over for its current period: what it told
-- counts as untold, and it is checked again now. A null team is the caller's own alert.
-- The rule, its revision and a team's history stay as they are: nothing was edited.
create function public.alert_rule_reset(person_id text,session_id text,channel text,client text,request uuid,
  team text,target uuid,expected_revision uuid,since date) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare rule_name text; is_enabled boolean; current_revision uuid; metric_name text; grain_name text; roles text[];
  today date=(clock_timestamp() at time zone 'UTC')::date;
  last_reset timestamptz; periods date[]; notes integer; messages integer;
begin
  -- Access first, then editor set and rule, as team_alert_apply and the delivery take them.
  perform from public.access_state a where a.id for share;
  if team is not null then
    perform from public.team_alert_editor_set s where s.role=team for update;
  end if;
  if channel is null or channel not in ('browser','api','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned and s.impersonated_by is null)
    or exists(select from public.access_impersonation i where i.target_session_id=session_id) then
    raise exception 'Original live session required' using errcode='42501',constraint='alert_reset_person'; end if;
  select array(select jsonb_array_elements_text(public.access_person(person_id)->'roles')) into roles;
  if team is not null then
    if not team=any(roles) then
      raise exception 'Unavailable' using errcode='42501',constraint='team_alert_member_required'; end if;
    if not exists(select from public.team_alert_editor e where e.role=team and e.user_id=person_id) then
      raise exception 'Editor required' using errcode='42501',constraint='team_alert_editor_required'; end if;
  end if;
  -- Only the two claims turn a message into one being sent, each under its own lock. With
  -- both held here none can start, so what is not being sent below cannot become so. They
  -- are taken before the rule, and the claims do not wait for them: no one waits in a ring.
  perform pg_advisory_xact_lock(hashtextextended('alert_message',0));
  perform pg_advisory_xact_lock(hashtextextended('notification_delivery',0));
  if team is null then
    rule_name='personal_'||replace(target::text,'-','');
    select r.enabled,r.revision,r.metric,r.grain,r.reset_at into is_enabled,current_revision,metric_name,grain_name,last_reset
      from public.personal_alert_rule r where r.id=target and r.user_id=person_id for update;
  else
    rule_name='team_'||replace(target::text,'-','');
    select r.enabled,r.revision,r.metric,r.grain,r.reset_at into is_enabled,current_revision,metric_name,grain_name,last_reset
      from public.team_alert_rule r where r.id=target and r.role=team for update;
  end if;
  if not found then raise no_data_found; end if;
  -- The period was read with this revision's grain.
  if expected_revision is distinct from current_revision then
    raise exception 'Revision changed' using errcode='23514',constraint='alert_reset_revision'; end if;
  -- Only the current period: the start of the last complete one, and a day of slack.
  if since is null or since>today or since<today-(case grain_name when 'day' then 2 when 'week' then 14 else 63 end) then
    raise exception 'alert reset period does not fit' using errcode='22023'; end if;
  -- That period, and the next one for a check that ran past midnight before this reset did.
  -- A rule that was daily and is now monthly keeps its other daily rows: the check of one
  -- month writes none of them again.
  periods=array[since,(since+case grain_name when 'day' then interval '1 day' when 'week' then interval '7 days'
    else interval '1 month' end)::date];
  if not is_enabled then
    raise exception 'Alert is paused' using errcode='23514',constraint='alert_reset_paused'; end if;
  -- A check that failed and waits for another try is not at work: the reset replaces it, and
  -- the new one starts at once with all its tries.
  if exists(select from public.alert_check c where c.status='pending' and (c.not_before is null or c.not_before<=clock_timestamp())
      and (c.personal_rule_id=target and team is null or c.team_rule_id=target and team is not null)) then
    raise exception 'Alert is being checked' using errcode='23514',constraint='alert_reset_checking'; end if;
  -- Each reset tells everyone again, so one alert gets one in 10 minutes. A check that
  -- failed is tried again by itself within them. The detail is when the next reset works.
  if last_reset>clock_timestamp()-interval '10 minutes' then
    raise exception 'Alert was reset recently' using errcode='23514',constraint='alert_reset_recent',
      detail=to_char((last_reset+interval '10 minutes') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'); end if;
  -- A check skips a member who muted the alert, so what they were told would not come
  -- back: their rows and messages stay out of everything below.
  -- Deleting a message that is being sent would lose the sender's answer: the finish of a
  -- handle that is gone changes nothing, and nobody would know whether it arrived.
  if exists(select from public.alert_message m join public.alert_message_event e on e.message_id=m.id
      where m.rule=rule_name and m.period=any(periods) and e.status='sending'
        and not exists(select from public.team_alert_mute t where t.rule_id=target and t.user_id=m.recipient_user_id))
    or exists(select from public.notification n join public.notification_delivery d on d.notification_id=n.id
      where n.rule=rule_name and n.period=any(periods) and d.status='sending'
        and not exists(select from public.team_alert_mute t where t.rule_id=target and t.user_id=n.recipient_user_id)) then
    raise exception 'Alert is being sent' using errcode='23514',constraint='alert_reset_sending'; end if;
  delete from public.notification n where n.rule=rule_name and n.period=any(periods)
    and not exists(select from public.team_alert_mute t where t.rule_id=target and t.user_id=n.recipient_user_id);
  get diagnostics notes=row_count;
  delete from public.alert_message m where m.rule=rule_name and m.period=any(periods)
    and not exists(select from public.team_alert_mute t where t.rule_id=target and t.user_id=m.recipient_user_id);
  get diagnostics messages=row_count;
  -- The save triggers ask for a check on a new revision only, so the reset asks as they do.
  if team is null then
    update public.personal_alert_rule r set reset_at=clock_timestamp() where r.id=target;
    insert into public.alert_check(id,personal_rule_id,datasets)
      values(gen_random_uuid(),target,array[split_part(metric_name,'.',1)])
    on conflict(personal_rule_id) do update set id=excluded.id,datasets=excluded.datasets,
      status='pending',requested_at=excluded.requested_at,finished_at=null,evaluated=0,failures=0;
  else
    update public.team_alert_rule r set reset_at=clock_timestamp() where r.id=target;
    insert into public.alert_check(id,team_rule_id,datasets)
      values(gen_random_uuid(),target,array[split_part(metric_name,'.',1)])
    on conflict(team_rule_id) do update set id=excluded.id,datasets=excluded.datasets,
      status='pending',requested_at=excluded.requested_at,finished_at=null,evaluated=0,failures=0;
  end if;
  -- The decision commits with the reset, so a failed audit rolls the reset back. A team's
  -- has a row for the change beside it, as its other changes have. The audit alone says how
  -- much was deleted: the answer would tell an editor how many members the alert told.
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,resource_kind,resource_id,decision,status,reason,"after")
    select 'person',person_id,roles,channel,client,session_id,request,row_action,
      case when team is null then 'personal_alert' else 'team_alert' end,target::text,'allow','ok','reset',
      jsonb_strip_nulls(jsonb_build_object('role',team,'since',since,'notifications',notes,'messages',messages))
    from unnest(case when team is null then array['reset'] else array['team_alert_reset','team_alert_decision'] end) row_action;
  perform pg_notify('alert_check','');
  -- A claim that met the locks above found nothing: the sender looks again.
  perform pg_notify('notification_delivery','');
  return jsonb_build_object('id',target,'period',since);
end $$;
--> statement-breakpoint
revoke all on function public.alert_rule_reset(text,text,text,text,uuid,text,uuid,uuid,date) from public;
--> statement-breakpoint
grant execute on function public.alert_rule_reset(text,text,text,text,uuid,text,uuid,uuid,date) to api_rw;
