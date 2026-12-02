-- Set one period through record_apply. Exact decimal text becomes JSON numeric
-- only in PostgreSQL. The caller groups these calls in one transaction.
create function public.record_budget_set(principal_kind text,principal_id text,principal_roles text[],channel text,
  client text,credential_kind text,credential_id text,request uuid,decision text,operation text,type_name text,
  target_id uuid,target jsonb,fields jsonb,decision_inputs jsonb default null)
returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  existing public.record;
  latest public.record_version;
  result jsonb;
  typed_fields jsonb;
  old_value text;
  unchanged boolean=false;
  observed public.audit_event;
  refusal_detail text;
  refusal_problem jsonb;
begin
  if type_name<>'budget' or principal_kind<>'person' then
    raise exception 'Budget sets require a person and the budget type' using errcode='42501';
  end if;
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'Budget sets require read committed isolation'
      using errcode='25000',constraint='record_period_isolation';
  end if;
  if operation='edit' then
    select jsonb_build_object('attach_metric',r.attach_metric,'attach_from',r.attach_from,
      'attach_to',r.attach_to,'attach_grain',r.attach_grain,'narrow',r.narrow)
      into target from public.record r where r.id=target_id and r.type=type_name;
  end if;
  -- Match the lock in record_target_check, including edits and unchanged sets.
  perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array('record_period',type_name,target->>'attach_metric')::text,0));
  select r.* into existing from public.record r
    cross join lateral (select hidden from public.record_version where record_id=r.id order by version desc limit 1) v
    where r.type=type_name and r.attach_metric=target->>'attach_metric'
      and r.attach_from=(target->>'attach_from')::date and r.attach_to=(target->>'attach_to')::date
      and r.attach_grain=target->>'attach_grain' and r.narrow=coalesce(target->'narrow','{}'::jsonb) and not v.hidden
    for update of r;
  if existing.id is not null then
    select * into latest from public.record_version where record_id=existing.id order by version desc limit 1;
    old_value=latest.fields->>'value';
  end if;
  if jsonb_typeof(fields->'value') is distinct from 'string' or
      (fields->>'value') !~ '^-?[0-9]+(\.[0-9]+)?$' then
    perform public.record_refuse(jsonb_build_object('code','records.field_type','field','value',
      'value',fields->'value','rule','an exact decimal string, without exponent notation'));
  end if;
  typed_fields=coalesce(latest.fields,'{}'::jsonb)||fields||jsonb_build_object('value',(fields->>'value')::numeric);
  unchanged=existing.id is not null and typed_fields=latest.fields;
  begin
    result=public.record_apply(principal_kind,principal_id,principal_roles,channel,client,credential_kind,
      credential_id,request,decision,case when operation='edit' or existing.id is not null then 'edit' else 'create' end,
      type_name,case when operation='edit' then target_id else existing.id end,
      case when operation<>'edit' and existing.id is null then target end,typed_fields,decision_inputs);
    if result is null then return null; end if;
    if unchanged then
      -- Keep the authoritative validation and decision, discard only its redundant
      -- version and audit, then retain that audit with the unchanged version.
      select * into strict observed from public.audit_event
        where request_id=request and resource_kind='record' and resource_id=existing.id::text
        order by id desc limit 1;
      raise exception 'Unchanged budget' using errcode='MBN01';
    end if;
  exception when sqlstate 'MBN01' then
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,
      action,resource_kind,resource_id,decision,status,metrics,after)
    values(observed.principal_kind,observed.principal_id,observed.roles,observed.via,observed.client_id,
      observed.session_id,observed.request_id,observed.action,observed.resource_kind,observed.resource_id,
      observed.decision,'unchanged',observed.metrics,observed.after||jsonb_build_object('version',latest.version));
    result=jsonb_build_object('id',existing.id,'version',latest.version);
  end;
  return result||target||jsonb_build_object('old',old_value,'new',typed_fields->>'value',
    'change',case when existing.id is null then 'new' when unchanged then 'unchanged' else 'changed' end);
exception when sqlstate 'MBR01' then
  get stacked diagnostics refusal_detail=pg_exception_detail;
  refusal_problem=refusal_detail::jsonb;
  if refusal_problem->>'field'='value' and jsonb_typeof(refusal_problem->'value')='number' then
    refusal_problem=refusal_problem||jsonb_build_object('value',refusal_problem->>'value');
  end if;
  perform public.record_refuse(refusal_problem);
end $$;
revoke all on function public.record_budget_set(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb) from public;
grant execute on function public.record_budget_set(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb) to api_rw;
