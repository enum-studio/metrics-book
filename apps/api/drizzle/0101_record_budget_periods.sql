ALTER TABLE "record_type" DROP CONSTRAINT "record_type_edit_check";--> statement-breakpoint
ALTER TABLE "record" ADD COLUMN "attach_grain" text;--> statement-breakpoint
ALTER TABLE "record" ADD CONSTRAINT "record_grain_check" CHECK ("record"."attach_grain" in ('day','week','month','quarter','year'));--> statement-breakpoint
ALTER TABLE "record_type" ADD CONSTRAINT "record_type_edit_check" CHECK ("record_type"."edit" in ('own','role','none','owner'));
--> statement-breakpoint

-- Added by hand below what drizzle-kit wrote. A period record attaches to one
-- whole day, ISO week, month, quarter or year of a metric. Postgres alone
-- decides its shape, that one live record of a type holds a metric's period,
-- and that a closed period does not change (rule 3, rule 15). A day is closed
-- once it is before the first day of the current UTC month: the complete
-- months docs/decisions/rollback_prune_expected_changes.md uses. A period with
-- one closed day is closed, since spreading it reaches every one of its days.
create or replace function public.record_target_check() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare
  declared public.record_type;
  problem jsonb;
  unit interval;
  period_start date;
  closed_before date=date_trunc('month',clock_timestamp() at time zone 'UTC')::date;
  holder public.record;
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
      or new.attach_to is not null or new.attach_grain is not null or new.narrow<>'{}'::jsonb then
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
  elsif declared.attach->>'date' is distinct from 'period' and new.attach_grain is not null then
    problem=jsonb_build_object('code','records.target_invalid','field','attach_grain','value',new.attach_grain,
      'rule','no grain: the type attaches to '||coalesce(declared.attach->>'date','a date'));
  elsif declared.attach->>'date'='point' and new.attach_to is not null then
    problem=jsonb_build_object('code','records.target_invalid','field','attach_to','value',new.attach_to,
      'rule','no end date: the type attaches to one date');
  elsif declared.attach->>'date'='range' and (new.attach_to is null or new.attach_to<new.attach_from) then
    problem=jsonb_build_object('code','records.target_invalid','field','attach_to','value',new.attach_to,
      'rule','an end date on or after attach_from');
  elsif declared.attach->>'date'='period' and (new.attach_grain is null or not coalesce(
      coalesce(declared.attach->'grains','["day","week","month","quarter","year"]'::jsonb) ? new.attach_grain,false)) then
    problem=jsonb_build_object('code','records.target_invalid','field','attach_grain','value',new.attach_grain,
      'rule','one of '||(select string_agg(g.v,', ') from jsonb_array_elements_text(
        coalesce(declared.attach->'grains','["day","week","month","quarter","year"]'::jsonb)) as g(v)));
  elsif declared.attach->>'date'='period' and new.narrow<>'{}'::jsonb then
    problem=jsonb_build_object('code','records.target_invalid','field','narrow','value',new.narrow,
      'rule','no dimension: a period record covers the whole metric');
  elsif declared.attach->>'date' is distinct from 'period' and exists(select from jsonb_each(new.narrow) n
    where not coalesce(declared.attach->'narrow_by' ? n.key,false) or jsonb_typeof(n.value)<>'string') then
    problem=jsonb_build_object('code','records.target_invalid','field','narrow','value',new.narrow,
      'rule','text values for '||coalesce((select string_agg(d.v,', ')
        from jsonb_array_elements_text(declared.attach->'narrow_by') as d(v)),'no dimension'));
  end if;
  if problem is null and declared.attach->>'date'='period' then
    unit=case new.attach_grain when 'day' then interval '1 day' when 'week' then interval '1 week'
      when 'month' then interval '1 month' when 'quarter' then interval '3 months' else interval '1 year' end;
    period_start=date_trunc(new.attach_grain,new.attach_from::timestamp)::date;
    if new.attach_from<>period_start then
      problem=jsonb_build_object('code','records.target_invalid','field','attach_from','value',new.attach_from,
        'rule','the first day of a '||new.attach_grain||case new.attach_grain when 'day' then ''
          when 'week' then ', a Monday' when 'month' then ', the 1st' when 'quarter' then ', 1 Jan, 1 Apr, 1 Jul or 1 Oct'
          else ', 1 Jan' end||': '||period_start);
    elsif new.attach_to is distinct from (period_start+unit)::date-1 then
      problem=jsonb_build_object('code','records.target_invalid','field','attach_to','value',new.attach_to,
        'rule','the last day of the '||new.attach_grain||' from '||new.attach_from||': '||((period_start+unit)::date-1));
    elsif new.attach_from<closed_before then
      problem=jsonb_build_object('code','records.period_closed','field','attach_from','value',closed_before,
        'rule','a period starting on or after '||closed_before||', the first day of the current month');
    elsif current_setting('transaction_isolation')<>'read committed' then
      -- The lookup below must see every committed period, which a snapshot
      -- older than the lock hides. SERIALIZABLE does not fail an overlapping
      -- pair against an autocommit writer, so only READ COMMITTED is allowed.
      raise exception 'Period records are written under READ COMMITTED'
        using errcode='25000',constraint='record_period_isolation';
    else
      -- One writer at a time per type and metric, so two creates cannot both
      -- find the period free.
      perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array('record_period',new.type,new.attach_metric)::text,0));
      select r.* into holder from public.record r
        where r.type=new.type and r.attach_metric=new.attach_metric
          and r.attach_from<=new.attach_to and r.attach_to>=new.attach_from
          and not coalesce((select v.hidden from public.record_version v where v.record_id=r.id
            order by v.version desc limit 1),true)
        order by r.attach_from,r.id limit 1;
      if found and holder.attach_grain=new.attach_grain and holder.attach_from=new.attach_from then
        problem=jsonb_build_object('code','records.period_taken','field','attach_from','value',holder.id,
          'rule','one '||new.type||' record per metric and period: record '||holder.id||' holds the '
            ||new.attach_grain||' from '||new.attach_from);
      elsif found then
        problem=jsonb_build_object('code','records.period_overlaps','field','attach_from','value',holder.id,
          'rule','no '||new.type||' periods that overlap: record '||holder.id||' holds the '
            ||holder.attach_grain||' from '||holder.attach_from||' to '||holder.attach_to);
      end if;
    end if;
  end if;
  if problem is not null then perform public.record_refuse(problem); end if;
  return new;
end $$;
--> statement-breakpoint
-- An edit or a hide of a closed period's record is refused as its create is:
-- every version passes this trigger, whichever function wrote it.
create or replace function public.record_version_check() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare
  problem jsonb;
  starts date;
  closed_before date=date_trunc('month',clock_timestamp() at time zone 'UTC')::date;
begin
  select r.attach_from into starts from public.record r where r.id=new.record_id and r.attach_grain is not null;
  if starts<closed_before then
    perform public.record_refuse(jsonb_build_object('code','records.period_closed','field','attach_from',
      'value',closed_before,'rule','a period starting on or after '||closed_before||', the first day of the current month'));
  end if;
  -- A hide copies fields its type may since have outgrown; it adds no value to check.
  if new.hidden then return new; end if;
  problem=public.record_fields_problem((select r.type from public.record r where r.id=new.record_id),new.fields);
  if problem is not null then perform public.record_refuse(problem); end if;
  return new;
end $$;
--> statement-breakpoint
-- record_apply and record_apply_unchecked take decision_inputs: what Cerbos
-- decided a write to an owner-edited type on. An allowed write to such a type
-- needs them, for the record's own metric, and its audit row keeps them.
drop function public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb);
drop function public.record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb);
--> statement-breakpoint
create function public.record_apply_unchecked(principal_kind text,principal_id text,principal_roles text[],channel text,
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
    else jsonb_build_object('authorization',decision_inputs) end;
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
  if decision_inputs is not null and jsonb_typeof(decision_inputs)<>'object' then
    raise exception 'Decision inputs are an object' using errcode='22023';
  end if;
  if decision='deny' then
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
      resource_kind,resource_id,decision,status,after)
    values(principal_kind,principal_id,coalesce(principal_roles,'{}'),channel,client,session_ref,request,
      'record_'||operation,'record_type',type_name,'deny','forbidden',jsonb_build_object('record_id',target_id)||decided);
    return null;
  elsif decision is distinct from 'allow' then
    raise exception 'Unknown record decision' using errcode='22023';
  end if;
  select * into declared from public.record_type t where t.name=type_name;
  if operation='create' then
    existing.id=gen_random_uuid();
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
      perform public.record_refuse(jsonb_build_object('code','records.record_unknown','field','id',
        'value',target_id,'rule','the id of a shown record of '||type_name));
    end if;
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
  -- An owner-edited type is decided on its metric's tags. Without the inputs
  -- for this record's metric, and at least one owner or admin role the
  -- principal holds, nothing shows what the allow rested on.
  if declared.edit='owner' and (jsonb_typeof(decision_inputs->'metric_tags') is distinct from 'array'
      or jsonb_typeof(decision_inputs->'owners_from') is distinct from 'array'
      or jsonb_typeof(decision_inputs->'matched_roles') is distinct from 'array'
      or decision_inputs->>'metric' is distinct from existing.attach_metric
      or jsonb_array_length(decision_inputs->'matched_roles')=0
      or exists(select from jsonb_array_elements(decision_inputs->'matched_roles') as m(v)
        where jsonb_typeof(m.v)<>'string' or not (m.v#>>'{}')=any(coalesce(principal_roles,'{}')))) then
    raise exception 'Owner decision inputs required' using errcode='42501',constraint='record_owner_decision';
  end if;
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
    resource_kind,resource_id,decision,status,metrics,after)
  values(principal_kind,principal_id,coalesce(principal_roles,'{}'),channel,client,session_ref,request,
    'record_'||operation,'record',existing.id::text,'allow','ok',
    case when existing.attach_metric is not null then array[existing.attach_metric] end,
    jsonb_build_object('type',type_name,'record_id',existing.id,'version',next_version,
      'entity_key',existing.entity_key,'attach_metric',existing.attach_metric,'attach_from',existing.attach_from,
      'attach_to',existing.attach_to,'narrow',existing.narrow)
      ||case when existing.attach_grain is null then '{}'::jsonb
        else jsonb_build_object('attach_grain',existing.attach_grain) end
      ||decided);
  if operation='create' then
    insert into public.record(id,type,entity_key,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind)
    values(existing.id,type_name,existing.entity_key,existing.attach_metric,existing.attach_from,existing.attach_to,
      existing.attach_grain,existing.narrow,principal_id,principal_kind);
  end if;
  insert into public.record_version(record_id,version,fields,hidden,author)
  values(existing.id,next_version,fields,operation='hide',principal_id);
  return jsonb_build_object('id',existing.id,'version',next_version);
end $$;
revoke all on function public.record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb) from public;
--> statement-breakpoint
create function public.record_apply(principal_kind text,principal_id text,principal_roles text[],channel text,
  client text,credential_kind text,credential_id text,request uuid,decision text,operation text,type_name text,
  target_id uuid,target jsonb,fields jsonb,decision_inputs jsonb default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if decision='allow' and operation in ('edit','hide') and exists (
    select from public.alert_follow_up f join public.record r on r.id=f.record_id
    where r.id=target_id and r.type=type_name
  ) then
    perform public.record_refuse(jsonb_build_object('code','records.follow_up_action_required','field','id',
      'value',target_id,'rule','a declared explanation action for an alert follow-up'));
  end if;
  return public.record_apply_unchecked(principal_kind,principal_id,principal_roles,channel,client,
    credential_kind,credential_id,request,decision,operation,type_name,target_id,target,fields,decision_inputs);
end $$;
revoke all on function public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb) from public;
grant execute on function public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb) to api_rw;
