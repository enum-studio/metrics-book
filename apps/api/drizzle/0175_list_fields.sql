-- An action's field may hold several choices (type list). Owner, search_path, grants
-- and volatility are those of 0047: replace keeps the first and third.
create or replace function public.declared_fields_problem(type_name text, declared_fields jsonb, fields jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog,public as $$
declare
  field jsonb;
  field_name text;
  given jsonb;
  low numeric;
  high numeric;
  known text[];
  chosen text;
  total int;
begin
  known=array(select e.v->>'name' from jsonb_array_elements(declared_fields) as e(v));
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
  for field in select e.v from jsonb_array_elements(declared_fields) as e(v) loop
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
    when 'list' then
      -- Several choices: distinct texts, so many, each one of the options where
      -- there are options, and else no longer than a fetched choice may be. The
      -- branches are apart because Postgres may evaluate either side of an "or".
      if jsonb_typeof(given)<>'array' then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','a list of choices');
      end if;
      if exists(select from jsonb_array_elements(given) as o(v) where jsonb_typeof(o.v)<>'string') then
        return jsonb_build_object('code','records.field_type','field',field_name,'value',given,'rule','a list of choices');
      end if;
      total=jsonb_array_length(given);
      low=coalesce(low,case when coalesce((field->>'required')::boolean,false) then 1 else 0 end);
      high=coalesce(high,least(coalesce(jsonb_array_length(field->'options'),50),50));
      if total<low or total>high then
        return jsonb_build_object('code','records.choice_count','field',field_name,'value',total,
          'rule','at least '||low||' and at most '||high||' choices');
      end if;
      select o.v into chosen from jsonb_array_elements_text(given) as o(v) group by o.v having count(*)>1 order by o.v limit 1;
      if found then
        return jsonb_build_object('code','records.choice_repeated','field',field_name,'value',chosen,'rule','each choice once');
      end if;
      if field ? 'options' then
        select o.v into chosen from jsonb_array_elements_text(given) with ordinality as o(v,n)
          where not coalesce(field->'options' ? o.v,false) order by o.n limit 1;
        if found then
          return jsonb_build_object('code','records.choice_unknown','field',field_name,'value',chosen,
            'rule','one of '||coalesce((select string_agg(o.v,', ') from jsonb_array_elements_text(field->'options') as o(v)),'no option'));
        end if;
      else
        select length(o.v) into total from jsonb_array_elements_text(given) as o(v) where length(o.v)>200 limit 1;
        if found then
          return jsonb_build_object('code','records.field_too_long','field',field_name,'value',total,
            'rule','at most 200 characters for each choice');
        end if;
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
        'rule','text, number, date, bool, choice, list or person');
    end case;
  end loop;
  return null;
end $$;
