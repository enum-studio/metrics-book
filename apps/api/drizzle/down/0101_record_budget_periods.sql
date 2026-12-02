-- Reverses 0101: no period records, no owner-edited types, and record_apply
-- without decision inputs.
DROP FUNCTION public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb);
DROP FUNCTION public.record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb);
--> statement-breakpoint
create function public.record_apply_unchecked(principal_kind text,principal_id text,principal_roles text[],channel text,
  client text,credential_kind text,credential_id text,request uuid,decision text,operation text,type_name text,
  target_id uuid,target jsonb,fields jsonb)
returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  declared public.record_type;
  existing public.record;
  latest public.record_version;
  next_version integer=1;
  session_ref text=case when credential_kind='session' then credential_id end;
begin
  if not coalesce((principal_kind='service_account' and principal_id='alerts' and channel='alert_check'
      and principal_roles=array['alerts'] and credential_kind='alert_check' and credential_id=request::text and operation='create'
      and exists(select from public.record_type where name=type_name and attach is not null)
      and fields->>'status'='open' and exists(select from public.alert_check c where c.id=request and c.status='pending'))
    or (principal_kind='person' and credential_kind='session'
      and exists(select from public.session s join public."user" u on u.id=s.user_id
        where s.id=credential_id and u.id=principal_id and s.expires_at>clock_timestamp() and not u.banned)
      and not exists(select from public.access_impersonation where target_session_id=credential_id))
    or (principal_kind='service_account' and principal_id<>'alerts' and credential_kind='api_key'
      and exists(select from public.service_account_api_key k where k.id::text=credential_id
        and k.account=principal_id and k.revoked_at is null and k.expires_at>clock_timestamp()))
    or (principal_kind='service_account' and principal_id<>'alerts' and credential_kind='key_pair'
      and exists(select from public.service_account_key k where k.client_id='sa:'||principal_id
        and k.kid=credential_id and k.revoked_at is null)),false) then
    raise exception 'Live credential required' using errcode='42501',constraint='record_principal_check';
  end if;
  if decision='deny' then
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
      resource_kind,resource_id,decision,status,after)
    values(principal_kind,principal_id,coalesce(principal_roles,'{}'),channel,client,session_ref,request,
      'record_'||operation,'record_type',type_name,'deny','forbidden',jsonb_build_object('record_id',target_id));
    return null;
  elsif decision is distinct from 'allow' then
    raise exception 'Unknown record decision' using errcode='22023';
  end if;
  if operation='create' then
    existing.id=gen_random_uuid();
    existing.entity_key=target->>'entity_key';
    existing.attach_metric=target->>'attach_metric';
    existing.attach_from=(target->>'attach_from')::date;
    existing.attach_to=(target->>'attach_to')::date;
    existing.narrow=coalesce(target->'narrow','{}'::jsonb);
  elsif operation in ('edit','hide') then
    select * into existing from public.record r where r.id=target_id and r.type=type_name for update;
    if found then
      select * into latest from public.record_version v where v.record_id=existing.id order by v.version desc limit 1;
    end if;
    if not found or latest.hidden then
      perform public.record_refuse(jsonb_build_object('code','records.record_unknown','field','id',
        'value',target_id,'rule','the id of a shown record of '||type_name));
    end if;
    select * into declared from public.record_type t where t.name=type_name;
    if declared.edit='none' then
      perform public.record_refuse(jsonb_build_object('code','records.edit_none','field','id',
        'value',target_id,'rule',type_name||' records do not change after they are written'));
    elsif declared.edit='own' and (existing.created_by<>principal_id or existing.created_by_kind<>principal_kind) then
      perform public.record_refuse(jsonb_build_object('code','records.edit_own','field','id',
        'value',target_id,'rule','only the author of a '||type_name||' record changes it'));
    end if;
    next_version=latest.version+1;
    if operation='hide' then fields=latest.fields; end if;
  else
    raise exception 'Unknown record operation' using errcode='22023';
  end if;
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
    resource_kind,resource_id,decision,status,metrics,after)
  values(principal_kind,principal_id,coalesce(principal_roles,'{}'),channel,client,session_ref,request,
    'record_'||operation,'record',existing.id::text,'allow','ok',
    case when existing.attach_metric is not null then array[existing.attach_metric] end,
    jsonb_build_object('type',type_name,'record_id',existing.id,'version',next_version,
      'entity_key',existing.entity_key,'attach_metric',existing.attach_metric,'attach_from',existing.attach_from,
      'attach_to',existing.attach_to,'narrow',existing.narrow));
  if operation='create' then
    insert into public.record(id,type,entity_key,attach_metric,attach_from,attach_to,narrow,created_by,created_by_kind)
    values(existing.id,type_name,existing.entity_key,existing.attach_metric,existing.attach_from,existing.attach_to,
      existing.narrow,principal_id,principal_kind);
  end if;
  insert into public.record_version(record_id,version,fields,hidden,author)
  values(existing.id,next_version,fields,operation='hide',principal_id);
  return jsonb_build_object('id',existing.id,'version',next_version);
end $$;
REVOKE ALL ON FUNCTION public.record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) FROM public;
--> statement-breakpoint
CREATE FUNCTION public.record_apply(principal_kind text,principal_id text,principal_roles text[],channel text,
  client text,credential_kind text,credential_id text,request uuid,decision text,operation text,type_name text,
  target_id uuid,target jsonb,fields jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF decision='allow' AND operation IN ('edit','hide') AND EXISTS (
    SELECT FROM public.alert_follow_up f JOIN public.record r ON r.id=f.record_id
    WHERE r.id=target_id AND r.type=type_name
  ) THEN
    PERFORM public.record_refuse(jsonb_build_object('code','records.follow_up_action_required','field','id',
      'value',target_id,'rule','a declared explanation action for an alert follow-up'));
  END IF;
  RETURN public.record_apply_unchecked(principal_kind,principal_id,principal_roles,channel,client,
    credential_kind,credential_id,request,decision,operation,type_name,target_id,target,fields);
END $$;
REVOKE ALL ON FUNCTION public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) FROM public;
GRANT EXECUTE ON FUNCTION public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) TO api_rw;
--> statement-breakpoint
create or replace function public.record_version_check() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare problem jsonb;
begin
  -- A hide copies fields its type may since have outgrown; it adds no value to check.
  if new.hidden then return new; end if;
  problem=public.record_fields_problem((select r.type from public.record r where r.id=new.record_id),new.fields);
  if problem is not null then perform public.record_refuse(problem); end if;
  return new;
end $$;
--> statement-breakpoint
create or replace function public.record_target_check() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare declared public.record_type; problem jsonb;
begin
  select * into declared from public.record_type t where t.name=new.type;
  if not found then
    problem=jsonb_build_object('code','records.type_unknown','field',null,'value',new.type,
      'rule','a record type the project declares');
  elsif declared.retired_at is not null then
    problem=jsonb_build_object('code','records.type_retired','field',null,'value',new.type,
      'rule','a record type the project declares');
  elsif declared.key is not null then
    if new.entity_key is null or new.entity_key='' or new.attach_metric is not null or new.attach_from is not null
      or new.attach_to is not null or new.narrow<>'{}'::jsonb then
      problem=jsonb_build_object('code','records.target_invalid','field','entity_key','value',new.entity_key,
        'rule','a key of '||declared.entity||' and no attachment');
    end if;
  elsif new.entity_key is not null or new.attach_metric is null or new.attach_from is null then
    problem=jsonb_build_object('code','records.target_invalid','field','attach_metric','value',new.attach_metric,
      'rule','a metric and a date, and no entity key');
  elsif jsonb_typeof(declared.attach->'metrics')='array' and not exists(
    select from jsonb_array_elements(declared.attach->'metrics') as m(v) where m.v->>'metric'=new.attach_metric) then
    problem=jsonb_build_object('code','records.target_invalid','field','attach_metric','value',new.attach_metric,
      'rule','one of '||(select string_agg(m.v->>'metric',', ') from jsonb_array_elements(declared.attach->'metrics') as m(v)));
  elsif declared.attach->>'date'='point' and new.attach_to is not null then
    problem=jsonb_build_object('code','records.target_invalid','field','attach_to','value',new.attach_to,
      'rule','no end date: the type attaches to one date');
  elsif declared.attach->>'date'='range' and (new.attach_to is null or new.attach_to<new.attach_from) then
    problem=jsonb_build_object('code','records.target_invalid','field','attach_to','value',new.attach_to,
      'rule','an end date on or after attach_from');
  elsif exists(select from jsonb_each(new.narrow) n
    where not coalesce(declared.attach->'narrow_by' ? n.key,false) or jsonb_typeof(n.value)<>'string') then
    problem=jsonb_build_object('code','records.target_invalid','field','narrow','value',new.narrow,
      'rule','text values for '||coalesce((select string_agg(d.v,', ')
        from jsonb_array_elements_text(declared.attach->'narrow_by') as d(v)),'no dimension'));
  end if;
  if problem is not null then perform public.record_refuse(problem); end if;
  return new;
end $$;
--> statement-breakpoint
ALTER TABLE "record" DROP CONSTRAINT "record_grain_check";--> statement-breakpoint
ALTER TABLE "record" DROP COLUMN "attach_grain";--> statement-breakpoint
ALTER TABLE "record_type" DROP CONSTRAINT "record_type_edit_check";--> statement-breakpoint
ALTER TABLE "record_type" ADD CONSTRAINT "record_type_edit_check" CHECK ("record_type"."edit" in ('own','role','none'));
