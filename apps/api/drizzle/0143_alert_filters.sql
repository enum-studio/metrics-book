ALTER TABLE "team_alert_change" DROP CONSTRAINT "team_alert_change_snapshots";--> statement-breakpoint
ALTER TABLE "personal_alert_rule" ADD COLUMN "filters" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_alert_rule" ADD COLUMN "breakdown" text;--> statement-breakpoint
ALTER TABLE "team_alert_rule" ADD COLUMN "filters" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "team_alert_rule" ADD COLUMN "breakdown" text;--> statement-breakpoint
-- What the API reads back, the database refuses to store otherwise: one malformed,
-- duplicated or overlong entry would fail every alert of its dataset at once. These are
-- pure checks, not security definers: every role that writes a rule must run them,
-- so api_rw may, and no other role (team_alert_apply runs as their owner).
create function public.alert_filters_valid(filters jsonb) returns boolean
language sql immutable parallel safe set search_path=pg_catalog as $$
  select case
    when jsonb_typeof(filters) is distinct from 'array' or jsonb_array_length(filters)>5 or octet_length(filters::text)>4096
      or jsonb_array_length(jsonb_path_query_array(filters,'strict $[*] ? (@.type() == "object" && @.field.type() == "string" && @.field like_regex "^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$" && !(@.field like_regex "^.{201}") && @.values.type() == "array" && @.values.size() >= 1 && @.values.size() <= 20 && !exists(@.values[*] ? (!(@.type() == "string" || @.type() == "boolean" || (@.type() == "number" && @ <= 1e308 && @ >= -1e308)))) && !exists(@.values[*] ? (@.type() == "string" && (@ == "" || @ like_regex "^.{201}" flag "s" || @ like_regex "[\\x01-\\x1f\\x7f-\\x9f]"))) && !exists(@.keyvalue() ? (@.key != "field" && @.key != "values")))'::jsonpath))<>jsonb_array_length(filters)
      then false
    -- A text value refuses, anywhere in it, what a budget split value refuses
    -- that renders as nothing or reorders the text around it: general
    -- categories Cf and Co, fillers, braille blank and variation selectors
    -- (the ranges of 0107, Unicode 16.0.0). A value that looks like "DK" is "DK".
    -- Spaces stay: a stored value may hold one, and a filter must match it.
    else coalesce((select count(distinct entry->>'field')=count(*) and bool_and((select count(distinct value)=count(*)
          and not bool_or(jsonb_typeof(value)='string' and (value#>>'{}') collate pg_catalog.pg_unicode_fast ~ U&'[\00AD\034F\0600-\0605\061C\06DD\070F\0890-\0891\08E2\115F-\1160\17B4-\17B5\180B-\180F\200B-\200F\202A-\202E\2060-\206F\2800\3164\E000-\F8FF\FE00-\FE0F\FEFF\FFA0\FFF9-\FFFB\+0110BD\+0110CD\+013430-\+01343F\+01BCA0-\+01BCA3\+01D173-\+01D17A\+0E0000-\+0E007F\+0E0100-\+0E01EF\+0F0000-\+0FFFFD\+100000-\+10FFFD]')
        from jsonb_array_elements(entry->'values') value))
      from jsonb_array_elements(filters) entry),true)
  end
$$;
revoke all on function public.alert_filters_valid(jsonb) from public;
grant execute on function public.alert_filters_valid(jsonb) to api_rw;
--> statement-breakpoint
create function public.alert_field_valid(field text) returns boolean
language sql immutable parallel safe set search_path=pg_catalog as $$
  select field ~ '^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$' and length(field)<=200
$$;
revoke all on function public.alert_field_valid(text) from public;
grant execute on function public.alert_field_valid(text) to api_rw;
--> statement-breakpoint
ALTER TABLE "personal_alert_rule" ADD CONSTRAINT "personal_alert_rule_filters" CHECK (public.alert_filters_valid("personal_alert_rule"."filters"));--> statement-breakpoint
ALTER TABLE "personal_alert_rule" ADD CONSTRAINT "personal_alert_rule_breakdown" CHECK ("personal_alert_rule"."breakdown" is null or public.alert_field_valid("personal_alert_rule"."breakdown"));--> statement-breakpoint
ALTER TABLE "team_alert_change" ADD CONSTRAINT "team_alert_change_snapshots" CHECK (("team_alert_change"."before" is null or octet_length("team_alert_change"."before"::text)<=8192) and ("team_alert_change"."after" is null or octet_length("team_alert_change"."after"::text)<=8192));--> statement-breakpoint
ALTER TABLE "team_alert_rule" ADD CONSTRAINT "team_alert_rule_filters" CHECK (public.alert_filters_valid("team_alert_rule"."filters"));--> statement-breakpoint
ALTER TABLE "team_alert_rule" ADD CONSTRAINT "team_alert_rule_breakdown" CHECK ("team_alert_rule"."breakdown" is null or public.alert_field_valid("team_alert_rule"."breakdown"));--> statement-breakpoint
-- A team alert's history and revision count its filters and breakdown, so an edit of
-- either alone is an update, and the database still derives each edit's action.
create or replace function public.team_alert_snapshot(rule public.team_alert_rule) returns jsonb
language sql immutable set search_path=pg_catalog,public as $$
  select jsonb_build_object('label',rule.label,'metric',rule.metric,'condition',rule.condition,'grain',rule.grain,'severity',rule.severity,
    'filters',rule.filters,'by',rule.breakdown,'enabled',rule.enabled)
$$;
revoke all on function public.team_alert_snapshot(public.team_alert_rule) from public;
grant execute on function public.team_alert_snapshot(public.team_alert_rule) to api_rw;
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
    insert into public.team_alert_rule(role,label,metric,condition,grain,severity,filters,breakdown,created_by,updated_by)
      values(team,change->>'label',change->>'metric',change->'when',change->>'grain',change->>'severity',coalesce(change->'filters','[]'::jsonb),change->>'by',person_id,person_id) returning * into result;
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
-- 0075 grants api_rw insert on named columns only. A personal alert's filters and
-- breakdown are set when it is made and never edited, so there is no update grant.
grant insert (filters,breakdown) on public.personal_alert_rule to api_rw;
--> statement-breakpoint
-- An alert preview reserves its whole cost in a bucket of its own, so the Alert
-- rules screen does not spend a person's query limit (services/rate-limit.ts,
-- ALERT_PREVIEW_RATE_LIMIT).
ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_bucket_check";--> statement-breakpoint
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read','alert_preview'));
