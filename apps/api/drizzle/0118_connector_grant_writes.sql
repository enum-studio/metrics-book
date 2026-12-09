-- A connector a person allowed (Claude, ChatGPT) writes on its grant once the
-- browser session that approved it has ended (docs/decisions/auth.md, 9
-- December 2026). Its credential is the client: the grant is live while the
-- person is not suspended, the client is enabled, the consent stands, and an
-- unrevoked, unexpired refresh token of that person and client comes from a
-- sign-in less than 30 days old: oauth.ts CONNECTOR_SECONDS, which must match
-- (connector-grant_security_test proves it). A revoke and
-- Sign out everywhere delete the consent and the refresh tokens, so they end
-- it at once. A token issued under an impersonation does not count while its
-- session row stands; the impersonation guard refuses consent and token
-- requests in the first place, so that is defence in depth. A connector is
-- only ever linked to /api/mcp, so a grant writes over MCP alone. The CLI
-- (mb-cli) and service accounts (sa:) make no consent and are never a
-- connector: the CLI writes only on its live session, as the browser does.
-- Like the session check it proves only that such a grant exists now; the api
-- checks the token's own issue time against revocations (authenticate.ts).
-- Better Auth's timestamps are UTC wall times, without a zone.
create function public.connector_grant_live(person_id text,client text) returns boolean
language sql volatile set search_path=pg_catalog,public as $$
  select person_id is not null and client is not null and client<>'mb-cli' and client not like 'sa:%'
    and exists(select from public."user" u where u.id=person_id and not u.banned)
    and exists(select from public.oauth_client c where c.client_id=client and c.disabled is not true)
    and exists(select from public.oauth_consent k where k.user_id=person_id and k.client_id=client)
    and exists(select from public.oauth_refresh_token t where t.user_id=person_id and t.client_id=client
      and t.revoked is null
      and t.expires_at>(pg_catalog.clock_timestamp() at time zone 'UTC')
      and t.auth_time>(pg_catalog.clock_timestamp() at time zone 'UTC')-interval '30 days'
      and not exists(select from public.session s where s.id=t.session_id and s.impersonated_by is not null)
      and not exists(select from public.access_impersonation i where i.target_session_id=t.session_id))
$$;
revoke all on function public.connector_grant_live(text,text) from public;
--> statement-breakpoint
create or replace function public.record_apply_unchecked(principal_kind text,principal_id text,principal_roles text[],channel text,
  client text,credential_kind text,credential_id text,request uuid,decision text,operation text,type_name text,
  target_id uuid,target jsonb,fields jsonb,decision_inputs jsonb default null)
returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  declared public.record_type;
  existing public.record;
  latest public.record_version;
  next_version integer=1;
  session_ref text=case when credential_kind='session' then credential_id end;
  decided jsonb=case when decision_inputs is null then '{}'::jsonb
    else pg_catalog.jsonb_build_object('authorization',decision_inputs) end;
begin
  if not coalesce((principal_kind='service_account' and principal_id='alerts' and channel='alert_check'
      and principal_roles=array['alerts'] and credential_kind='alert_check' and credential_id=request::text and operation='create'
      and exists(select from public.record_type where name=type_name and attach is not null)
      and fields->>'status'='open' and exists(select from public.alert_check c where c.id=request and c.status='pending'))
    or (principal_kind='person' and credential_kind='session'
      and exists(select from public.session s join public."user" u on u.id=s.user_id
        where s.id=credential_id and u.id=principal_id and s.expires_at>pg_catalog.clock_timestamp() and not u.banned)
      and not exists(select from public.access_impersonation where target_session_id=credential_id))
    or (principal_kind='person' and credential_kind='oauth_grant' and credential_id=client and channel='mcp'
      and public.connector_grant_live(principal_id,credential_id))
    or (principal_kind='service_account' and principal_id<>'alerts' and credential_kind='api_key'
      and exists(select from public.service_account_api_key k where k.id::text=credential_id
        and k.account=principal_id and k.revoked_at is null and k.expires_at>pg_catalog.clock_timestamp()))
    or (principal_kind='service_account' and principal_id<>'alerts' and credential_kind='key_pair'
      and exists(select from public.service_account_key k where k.client_id='sa:'||principal_id
        and k.kid=credential_id and k.revoked_at is null)),false) then
    raise exception 'Live credential required' using errcode='42501',constraint='record_principal_check';
  end if;
  if decision_inputs is not null and pg_catalog.jsonb_typeof(decision_inputs)<>'object' then
    raise exception 'Decision inputs are an object' using errcode='22023';
  end if;
  if decision='deny' then
    if operation in ('edit','hide') then
      select * into existing from public.record r where r.id=target_id and r.type=type_name;
      target=case when found then pg_catalog.jsonb_build_object(
        'attach_metric',existing.attach_metric,'attach_from',existing.attach_from,
        'attach_to',existing.attach_to,'attach_grain',existing.attach_grain,'narrow',existing.narrow) end;
    end if;
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
      resource_kind,resource_id,decision,status,after)
    values(principal_kind,principal_id,coalesce(principal_roles,'{}'),channel,client,session_ref,request,
      'record_'||operation,'record_type',type_name,'deny','forbidden',pg_catalog.jsonb_build_object('record_id',target_id)||decided
      ||case when target is null then '{}'::jsonb else pg_catalog.jsonb_build_object(
        'attach_metric',target->'attach_metric','attach_from',target->'attach_from',
        'attach_to',target->'attach_to','attach_grain',target->'attach_grain',
        'narrow',coalesce(target->'narrow','{}'::jsonb)) end);
    return null;
  elsif decision is distinct from 'allow' then
    raise exception 'Unknown record decision' using errcode='22023';
  end if;
  select * into declared from public.record_type t where t.name=type_name;
  if operation='create' then
    existing.id=pg_catalog.gen_random_uuid();
    existing.entity_key=target->>'entity_key';
    existing.attach_metric=target->>'attach_metric';
    existing.attach_from=(target->>'attach_from')::date;
    existing.attach_to=(target->>'attach_to')::date;
    existing.attach_grain=target->>'attach_grain';
    existing.narrow=coalesce(target->'narrow','{}'::jsonb);
  elsif operation in ('edit','hide') then
    select * into existing from public.record r where r.id=target_id and r.type=type_name for update;
    if found then
      select * into latest from public.record_version v where v.record_id=existing.id order by v.version desc limit 1;
    end if;
    if not found or latest.hidden then
      perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.record_unknown','field','id',
        'value',target_id,'rule','the id of a shown record of '||type_name));
    end if;
    if declared.edit='none' then
      perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.edit_none','field','id',
        'value',target_id,'rule',type_name||' records do not change after they are written'));
    elsif declared.edit='own' and (existing.created_by<>principal_id or existing.created_by_kind<>principal_kind) then
      perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.edit_own','field','id',
        'value',target_id,'rule','only the author of a '||type_name||' record changes it'));
    end if;
    next_version=latest.version+1;
    if operation='hide' then fields=latest.fields; end if;
  else
    raise exception 'Unknown record operation' using errcode='22023';
  end if;
  -- An owner-edited type is decided on its metric's tags. Without the inputs
  -- for this record's metric, and at least one owner or admin role the
  -- principal holds, nothing shows what the allow rested on.
  if declared.edit='owner' and (pg_catalog.jsonb_typeof(decision_inputs->'metric_tags') is distinct from 'array'
      or pg_catalog.jsonb_typeof(decision_inputs->'owners_from') is distinct from 'array'
      or pg_catalog.jsonb_typeof(decision_inputs->'matched_roles') is distinct from 'array'
      or decision_inputs->>'metric' is distinct from existing.attach_metric
      or pg_catalog.jsonb_array_length(decision_inputs->'matched_roles')=0
      or exists(select from pg_catalog.jsonb_array_elements(decision_inputs->'matched_roles') as m(v)
        where pg_catalog.jsonb_typeof(m.v)<>'string' or not (m.v#>>'{}')=any(coalesce(principal_roles,'{}')))) then
    raise exception 'Owner decision inputs required' using errcode='42501',constraint='record_owner_decision';
  end if;
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
    resource_kind,resource_id,decision,status,metrics,after)
  values(principal_kind,principal_id,coalesce(principal_roles,'{}'),channel,client,session_ref,request,
    'record_'||operation,'record',existing.id::text,'allow','ok',
    case when existing.attach_metric is not null then array[existing.attach_metric] end,
    pg_catalog.jsonb_build_object('type',type_name,'record_id',existing.id,'version',next_version,
      'entity_key',existing.entity_key,'attach_metric',existing.attach_metric,'attach_from',existing.attach_from,
      'attach_to',existing.attach_to,'narrow',existing.narrow)
      ||case when existing.attach_grain is null then '{}'::jsonb
        else pg_catalog.jsonb_build_object('attach_grain',existing.attach_grain) end
      ||decided);
  if operation='create' then
    insert into public.record(id,type,entity_key,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind)
    values(existing.id,type_name,existing.entity_key,existing.attach_metric,existing.attach_from,existing.attach_to,
      existing.attach_grain,existing.narrow,principal_id,principal_kind);
  end if;
  insert into public.record_version(record_id,version,fields,hidden,author)
  values(existing.id,next_version,fields,operation='hide',principal_id);
  return pg_catalog.jsonb_build_object('id',existing.id,'version',next_version);
end $$;
revoke all on function public.record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb) from public;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.alert_follow_up_explain(person_id text,person_roles text[],channel text,client text,
  session_id text,request uuid,follow_up_type text,follow_up_id uuid,annotation_type text,explanation jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  follow_up public.record;
  latest public.record_version;
  annotation jsonb;
  attachment jsonb;
  -- A connector a person allowed writes on its grant, named by its client;
  -- the browser and the CLI write on their session (connector_grant_live).
  credential_kind text=CASE WHEN session_id IS NULL THEN 'oauth_grant' ELSE 'session' END;
  credential_id text=coalesce(session_id,client);
BEGIN
  SELECT r.* INTO follow_up
  FROM public.record r
  WHERE r.id=follow_up_id AND r.type=follow_up_type
    AND EXISTS (SELECT FROM public.alert_follow_up f WHERE f.record_id=r.id AND f.annotation_id IS NULL)
  FOR UPDATE OF r;
  IF FOUND THEN
    SELECT * INTO latest FROM public.record_version v
    WHERE v.record_id=follow_up.id ORDER BY v.version DESC LIMIT 1;
  END IF;
  IF NOT FOUND OR latest.hidden OR latest.fields->>'status' IS DISTINCT FROM 'open'
    OR latest.fields->>'assignee' IS DISTINCT FROM person_id THEN
    PERFORM public.record_refuse(jsonb_build_object('code','records.record_unknown','field','id',
      'value',follow_up_id,'rule','the id of an open follow-up assigned to you'));
  END IF;

  SELECT t.attach INTO attachment FROM public.record_type t WHERE t.name=annotation_type;
  IF attachment IS NULL OR annotation_type=follow_up_type THEN
    PERFORM public.record_refuse(jsonb_build_object('code','records.target_invalid','field','type',
      'value',annotation_type,'rule','a separate metric annotation type'));
  END IF;
  IF jsonb_typeof(explanation->'text') IS DISTINCT FROM 'string' OR explanation->>'text' !~ '[^[:space:]]' THEN
    PERFORM public.record_refuse(jsonb_build_object('code','records.field_required','field','text',
      'value',null,'rule','a nonempty explanation'));
  END IF;

  annotation=public.record_apply_unchecked('person',person_id,person_roles,channel,client,credential_kind,credential_id,
    request,'allow','create',annotation_type,null,
    jsonb_build_object('attach_metric',follow_up.attach_metric,'attach_from',follow_up.attach_from,
      'attach_to',CASE WHEN attachment->>'date'='range' THEN follow_up.attach_from END),explanation);
  UPDATE public.alert_follow_up f SET annotation_id=(annotation->>'id')::uuid WHERE f.record_id=follow_up.id;
  RETURN public.record_apply_unchecked('person',person_id,person_roles,channel,client,credential_kind,credential_id,
    request,'allow','edit',follow_up_type,follow_up.id,null,latest.fields||'{"status":"done"}'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.alert_follow_up_explain(text,text[],text,text,text,uuid,text,uuid,text,jsonb) FROM public;
GRANT EXECUTE ON FUNCTION public.alert_follow_up_explain(text,text[],text,text,text,uuid,text,uuid,text,jsonb) TO api_rw;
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
create or replace function public.team_alert_mute_apply(person_id text,session_id text,channel text,client text,request uuid,target uuid,muted boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare rule public.team_alert_rule;
begin
  perform from public.access_state where id for share;
  select * into rule from public.team_alert_rule where id=target for update;
  if not found or not coalesce(public.access_person(person_id)->'roles' ? rule.role,false) then raise no_data_found; end if;
  if channel not in ('browser','api','cli','mcp') or not ((exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned and s.impersonated_by is null)
    and not exists(select from public.access_impersonation where target_session_id=session_id))
    or (channel='mcp' and session_id is null and public.connector_grant_live(person_id,client))) then raise insufficient_privilege; end if;
  if muted then insert into public.team_alert_mute(rule_id,user_id) values(target,person_id) on conflict do nothing;
  else delete from public.team_alert_mute where rule_id=target and user_id=person_id; end if;
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,resource_kind,resource_id,decision,status,"after")
    values('person',person_id,array(select jsonb_array_elements_text(public.access_person(person_id)->'roles')),channel,client,session_id,request,
      'team_alert_mute','team_alert',target::text,'allow','ok',jsonb_build_object('role',rule.role,'muted',muted));
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,resource_kind,resource_id,decision,status,reason)
    values('person',person_id,array(select jsonb_array_elements_text(public.access_person(person_id)->'roles')),channel,client,session_id,request,
      'team_alert_decision','team_alert',target::text,'allow','ok','mute');
  return jsonb_build_object('id',target,'muted',muted);
end $$;
revoke all on function public.team_alert_mute_apply(text,text,text,text,uuid,uuid,boolean) from public;
grant execute on function public.team_alert_mute_apply(text,text,text,text,uuid,uuid,boolean) to api_rw;
