drop function public.record_fields_problem(text,jsonb);
--> statement-breakpoint
create function public.record_fields_problem(type_name text, fields jsonb, proposed_fields jsonb default null) returns jsonb
language plpgsql volatile set search_path=pg_catalog,public as $$
declare
  declared public.record_type;
  field jsonb;
  field_name text;
  given jsonb;
  low numeric;
  high numeric;
  decimals integer;
  known text[];
begin
  select * into declared from public.record_type where record_type.name=type_name for key share;
  if not found then return null; end if;
  if proposed_fields is not null then
    declared.fields=proposed_fields;
    declared.retired_at=null;
  end if;
  if declared.retired_at is not null then
    return jsonb_build_object('code','records.type_retired','field',null,'value',type_name,
      'rule','a record type the project declares');
  end if;
  known=array(select e.v->>'name' from jsonb_array_elements(declared.fields) as e(v));
  if jsonb_typeof(fields) is distinct from 'object' then
    return jsonb_build_object('code','records.field_type','field',null,'value',jsonb_typeof(fields),
      'rule','an object of field values');
  end if;
  for field_name in select k.v from jsonb_object_keys(fields) as k(v) order by k.v loop
    if not field_name=any(known) then
      return jsonb_build_object('code','records.field_unknown','field',field_name,'value',field_name,
        'rule','a field of '||type_name||': '||array_to_string(known,', '));
    end if;
  end loop;
  for field in select e.v from jsonb_array_elements(declared.fields) as e(v) loop
    field_name=field->>'name';
    given=fields->field_name;
    if given is null or given='null'::jsonb then
      if (field->>'required')::boolean then
        return jsonb_build_object('code','records.field_required','field',field_name,'value',null,'rule','required');
      end if;
      continue;
    end if;
    low=(field->>'min')::numeric;
    high=(field->>'max')::numeric;
    case field->>'type'
    when 'text' then
      if jsonb_typeof(given)<>'string' then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','text');
      end if;
      if length(given#>>'{}')>high then
        return jsonb_build_object('code','records.field_too_long','field',field_name,'value',length(given#>>'{}'),
          'rule','at most '||high||' characters');
      end if;
    when 'number' then
      if jsonb_typeof(given)<>'number' then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','a number');
      end if;
      decimals=(field->>'scale')::integer;
      if decimals is null or decimals not between 0 and 9
        or given::numeric<>trunc(given::numeric,decimals) then
        return jsonb_build_object('code','records.field_scale','field',field_name,'value',given,
          'rule','at most '||decimals||' decimal places');
      end if;
      if abs(given::numeric)>=power(10::numeric,38-decimals) then
        return jsonb_build_object('code','records.field_out_of_range','field',field_name,'value',given,
          'rule','fits decimal(38,'||decimals||') without rounding');
      end if;
      if given::numeric<low or given::numeric>high then
        return jsonb_build_object('code','records.field_out_of_range','field',field_name,'value',given,
          'rule',concat_ws(' and ','at least '||low,'at most '||high));
      end if;
    when 'date' then
      if jsonb_typeof(given)<>'string' or given#>>'{}' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','a date as YYYY-MM-DD');
      end if;
      begin
        perform (given#>>'{}')::date;
      exception when datetime_field_overflow or invalid_datetime_format then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','a date as YYYY-MM-DD');
      end;
    when 'bool' then
      if jsonb_typeof(given)<>'boolean' then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','true or false');
      end if;
    when 'choice' then
      if jsonb_typeof(given)<>'string' then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','one of the options');
      end if;
      if not coalesce(field->'options' ? (given#>>'{}'),false) then
        return jsonb_build_object('code','records.choice_unknown','field',field_name,'value',given,
          'rule','one of '||coalesce((select string_agg(o.v,', ') from jsonb_array_elements_text(field->'options') as o(v)),'no option'));
      end if;
    when 'person' then
      if jsonb_typeof(given)<>'string' then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','the id of a person');
      end if;
      if not exists(select from public."user" u where u.id=given#>>'{}') then
        return jsonb_build_object('code','records.person_unknown','field',field_name,'value',given,'rule','the id of a person');
      end if;
    else
      return jsonb_build_object('code','records.field_type','field',field_name,'value',field->'type',
        'rule','text, number, date, bool, choice or person');
    end case;
  end loop;
  return null;
end $$;
revoke all on function public.record_fields_problem(text,jsonb,jsonb) from public;
