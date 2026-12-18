-- Reverses 0143: personal and team alerts have no filters or breakdown. A rule that has
-- either has no older form, so this stops while one exists, and while a team alert's
-- history still holds one: delete that rule, do not edit it.
do $$
begin
  if exists (select from public.personal_alert_rule where filters<>'[]'::jsonb or breakdown is not null)
    or exists (select from public.team_alert_rule where filters<>'[]'::jsonb or breakdown is not null) then
    raise exception 'an alert still has filters or a breakdown; remove them or the alert first' using errcode='23514';
  end if;
  if exists (select from public.team_alert_change c join public.team_alert_rule r on r.id=c.rule_id
      where coalesce(c."before"->'filters','[]'::jsonb)<>'[]'::jsonb or coalesce(c."after"->'filters','[]'::jsonb)<>'[]'::jsonb
        or jsonb_typeof(c."before"->'by')='string' or jsonb_typeof(c."after"->'by')='string') then
    raise exception 'a team alert history still holds filters or a breakdown; delete that rule, do not edit it' using errcode='23514';
  end if;
end $$;
--> statement-breakpoint
-- The older API reads every snapshot strictly and refuses unknown keys, in the team list's
-- latest change and in history. Every row since 0143 holds both keys, if only as [] and
-- null, so they go from every row, a deleted rule's included.
-- The older API cannot read these keys, so they go from every snapshot, a deleted
-- rule's too: after this downgrade its history no longer shows what it filtered.
update public.team_alert_change set "before"="before"-'filters'-'by',"after"="after"-'filters'-'by'
  where "before" ?| array['filters','by'] or "after" ?| array['filters','by'];
--> statement-breakpoint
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
    insert into public.team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by)
      values(team,change->>'label',change->>'metric',change->'when',change->>'grain',change->>'severity',person_id,person_id) returning * into result;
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
revoke all on function public.team_alert_apply(text,text,text,text,uuid,jsonb) from public;
grant execute on function public.team_alert_apply(text,text,text,text,uuid,jsonb) to api_rw;
--> statement-breakpoint
create or replace function public.team_alert_snapshot(rule public.team_alert_rule) returns jsonb
language sql immutable set search_path=pg_catalog,public as $$
  select jsonb_build_object('label',rule.label,'metric',rule.metric,'condition',rule.condition,'grain',rule.grain,'severity',rule.severity,'enabled',rule.enabled)
$$;
revoke all on function public.team_alert_snapshot(public.team_alert_rule) from public;
grant execute on function public.team_alert_snapshot(public.team_alert_rule) to api_rw;
--> statement-breakpoint
-- A deleted rule's history may hold a snapshot over 2048 bytes from a long filter list.
-- No row reads that snapshot's filters any more, so the older limit returns unvalidated.
ALTER TABLE public.team_alert_change DROP CONSTRAINT team_alert_change_snapshots;
--> statement-breakpoint
ALTER TABLE public.team_alert_change ADD CONSTRAINT team_alert_change_snapshots CHECK (("team_alert_change"."before" is null or octet_length("team_alert_change"."before"::text)<=2048) and ("team_alert_change"."after" is null or octet_length("team_alert_change"."after"::text)<=2048)) NOT VALID;
--> statement-breakpoint
ALTER TABLE public.team_alert_rule DROP CONSTRAINT team_alert_rule_filters;
--> statement-breakpoint
ALTER TABLE public.team_alert_rule DROP CONSTRAINT team_alert_rule_breakdown;
--> statement-breakpoint
ALTER TABLE public.personal_alert_rule DROP CONSTRAINT personal_alert_rule_filters;
--> statement-breakpoint
ALTER TABLE public.personal_alert_rule DROP CONSTRAINT personal_alert_rule_breakdown;
--> statement-breakpoint
drop function public.alert_filters_valid(jsonb);
--> statement-breakpoint
drop function public.alert_field_valid(text);
--> statement-breakpoint
revoke insert (filters,breakdown) on public.personal_alert_rule from api_rw;
--> statement-breakpoint
ALTER TABLE public.team_alert_rule DROP COLUMN breakdown;
--> statement-breakpoint
ALTER TABLE public.team_alert_rule DROP COLUMN filters;
--> statement-breakpoint
ALTER TABLE public.personal_alert_rule DROP COLUMN breakdown;
--> statement-breakpoint
ALTER TABLE public.personal_alert_rule DROP COLUMN filters;
--> statement-breakpoint
-- Alert previews have no bucket of their own before 0143.
DELETE FROM public.query_rate WHERE bucket = 'alert_preview';
--> statement-breakpoint
ALTER TABLE public.query_rate DROP CONSTRAINT query_rate_bucket_check;
--> statement-breakpoint
ALTER TABLE public.query_rate ADD CONSTRAINT query_rate_bucket_check CHECK (bucket in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read'));
