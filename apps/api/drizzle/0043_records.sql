CREATE TABLE "record" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"entity_key" text,
	"attach_metric" text,
	"attach_from" date,
	"attach_to" date,
	"narrow" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_by_kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_bounds_check" CHECK (length("record"."entity_key") <= 1024 and length("record"."attach_metric") <= 256 and jsonb_typeof("record"."narrow") = 'object' and octet_length("record"."narrow"::text) <= 4096 and length("record"."created_by") between 1 and 256 and "record"."created_by_kind" in ('person','service_account'))
);
--> statement-breakpoint
CREATE TABLE "record_type" (
	"name" text PRIMARY KEY NOT NULL,
	"entity" text,
	"key" text,
	"attach" jsonb,
	"fields" jsonb NOT NULL,
	"edit" text NOT NULL,
	"roles" text[] DEFAULT '{}'::text[] NOT NULL,
	"publish" boolean DEFAULT false NOT NULL,
	"deployed_at" timestamp with time zone NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "record_type_edit_check" CHECK ("record_type"."edit" in ('own','role','none')),
	CONSTRAINT "record_type_target_check" CHECK (("record_type"."key" is null) <> ("record_type"."attach" is null) and ("record_type"."entity" is null) = ("record_type"."key" is null)),
	CONSTRAINT "record_type_fields_check" CHECK (jsonb_typeof("record_type"."fields") = 'array')
);
--> statement-breakpoint
CREATE TABLE "record_version" (
	"record_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"fields" jsonb NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"author" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "record_version_record_id_version_pk" PRIMARY KEY("record_id","version"),
	CONSTRAINT "record_version_bounds_check" CHECK ("record_version"."version" >= 1 and octet_length("record_version"."fields"::text) <= 65536 and length("record_version"."author") between 1 and 256)
);
--> statement-breakpoint
ALTER TABLE "record" ADD CONSTRAINT "record_type_record_type_name_fk" FOREIGN KEY ("type") REFERENCES "public"."record_type"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_version" ADD CONSTRAINT "record_version_record_id_record_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."record"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "record_type_entity_key_idx" ON "record" USING btree ("type","entity_key");--> statement-breakpoint
CREATE INDEX "record_type_attach_idx" ON "record" USING btree ("type","attach_metric","attach_from");
--> statement-breakpoint

-- Added by hand below what drizzle-kit wrote. Records are data, written only
-- through record_apply in the audit row's transaction, and never changed: an
-- edit or a hide is a new version. The migrator owns the tables and
-- record_apply; api_rw reads the tables and calls record_apply.
-- The record_version trigger is the one check of a record's fields (rule 3).
create function public.record_refuse(problem jsonb) returns void
language plpgsql volatile set search_path=pg_catalog,public as $$
begin
  raise exception '%', problem->>'code' using errcode='MBR01', detail=problem::text;
end $$;
revoke all on function public.record_refuse(jsonb) from public;
--> statement-breakpoint
create function public.record_fields_problem(type_name text, fields jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog,public as $$
declare
  declared public.record_type;
  field jsonb;
  field_name text;
  given jsonb;
  low numeric;
  high numeric;
  known text[];
begin
  select * into declared from public.record_type where record_type.name=type_name;
  if not found then return null; end if;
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
revoke all on function public.record_fields_problem(text,jsonb) from public;
--> statement-breakpoint
create function public.record_version_check() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare problem jsonb;
begin
  -- A hide copies fields its type may since have outgrown; it adds no value to check.
  if new.hidden then return new; end if;
  problem=public.record_fields_problem((select r.type from public.record r where r.id=new.record_id),new.fields);
  if problem is not null then perform public.record_refuse(problem); end if;
  return new;
end $$;
revoke all on function public.record_version_check() from public;
create trigger record_version_fields before insert on public.record_version
  for each row execute function public.record_version_check();
--> statement-breakpoint
-- A check cannot read record_type, so this trigger ties a record's target to
-- its type: an entity key for a type on an entity, a metric and dates for an
-- attached type.
create function public.record_target_check() returns trigger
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
revoke all on function public.record_target_check() from public;
create trigger record_target before insert on public.record
  for each row execute function public.record_target_check();
--> statement-breakpoint
-- No role changes or deletes a record or a version, the owner included. A
-- retired type is frozen too, except that a type declared again returns.
create function public.record_insert_only() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
  if tg_table_name='record_type' and tg_level='ROW' then
    if old.retired_at is null then return coalesce(new,old); end if;
    if tg_op='UPDATE' and new.retired_at is null then return new; end if;
  end if;
  raise exception 'Records are insert only' using errcode='42501',constraint='record_insert_only';
end $$;
revoke all on function public.record_insert_only() from public;
create trigger record_insert_only before update or delete on public.record
  for each row execute function public.record_insert_only();
create trigger record_insert_only before update or delete on public.record_version
  for each row execute function public.record_insert_only();
create trigger record_insert_only before update or delete on public.record_type
  for each row execute function public.record_insert_only();
create trigger record_no_truncate before truncate on public.record
  for each statement execute function public.record_insert_only();
create trigger record_no_truncate before truncate on public.record_version
  for each statement execute function public.record_insert_only();
create trigger record_no_truncate before truncate on public.record_type
  for each statement execute function public.record_insert_only();
--> statement-breakpoint
-- A record write's evidence comes only from record_apply, which runs as the
-- migrator. SECURITY INVOKER is essential: a definer would disguise the writer.
create function public.record_audit_guard() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
  if new.resource_kind='record' and new.decision='allow' and current_user<>'migrator' then
    raise exception 'Reserved record evidence' using errcode='42501';
  end if;
  return new;
end $$;
revoke all on function public.record_audit_guard() from public;
create trigger record_reserved_audit before insert on public.audit_event
  for each row execute function public.record_audit_guard();
--> statement-breakpoint
-- The api calls this with Cerbos's decision on the record type. It refuses
-- unless the principal holds a live credential: a person's own unexpired
-- session, not impersonated, or a service account's unrevoked key. A deny is
-- written to audit_event alone. An allow writes the audit row, then the record
-- and its first version (create) or a new version (edit, hide), in the caller's
-- transaction. The audit row names the record and its target, never a field value.
create function public.record_apply(principal_kind text,principal_id text,principal_roles text[],channel text,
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
  if not coalesce((principal_kind='person' and credential_kind='session'
      and exists(select from public.session s join public."user" u on u.id=s.user_id
        where s.id=credential_id and u.id=principal_id and s.expires_at>clock_timestamp() and not u.banned)
      and not exists(select from public.access_impersonation where target_session_id=credential_id))
    or (principal_kind='service_account' and credential_kind='api_key'
      and exists(select from public.service_account_api_key k where k.id::text=credential_id
        and k.account=principal_id and k.revoked_at is null and k.expires_at>clock_timestamp()))
    or (principal_kind='service_account' and credential_kind='key_pair'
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
revoke all on function public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) from public;
grant execute on function public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) to api_rw;
grant select on public.record_type,public.record,public.record_version to api_rw;