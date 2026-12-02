create function public.declared_fields_problem(type_name text, declared_fields jsonb, fields jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog,public as $$
declare
  field jsonb;
  field_name text;
  given jsonb;
  low numeric;
  high numeric;
  known text[];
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
revoke all on function public.declared_fields_problem(text,jsonb,jsonb) from public;
--> statement-breakpoint
create or replace function public.record_fields_problem(type_name text, fields jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog,public as $$
declare declared public.record_type;
begin
  select * into declared from public.record_type where record_type.name=type_name;
  if not found then return null; end if;
  if declared.retired_at is not null then
    return jsonb_build_object('code','records.type_retired','field',null,'value',type_name,'rule','a record type the project declares');
  end if;
  return public.declared_fields_problem(type_name,declared.fields,fields);
end $$;
--> statement-breakpoint
CREATE TABLE "action_send" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action" text NOT NULL,
	"connection" text NOT NULL,
	"operation" text NOT NULL,
	"entity_key" text NOT NULL,
	"fields" jsonb NOT NULL,
	"requested_by" text NOT NULL,
	"requested_by_kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"requested_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"body_digest" text NOT NULL,
	"operation_digest" text NOT NULL,
	CONSTRAINT "action_send_binding_unique" UNIQUE("id","connection","operation","body_digest","operation_digest"),
	CONSTRAINT "action_send_names_check" CHECK ("action_send"."action" ~ '^[a-z][a-z0-9_]{0,62}$' and "action_send"."connection" ~ '^[a-z][a-z0-9_]{0,62}$' and "action_send"."operation" ~ '^[a-z][a-z0-9_]{0,62}$'),
	CONSTRAINT "action_send_body_check" CHECK (length("action_send"."entity_key") between 1 and 1024 and jsonb_typeof("action_send"."fields") = 'object' and octet_length(jsonb_build_object('action',"action_send"."action",'entity_key', "action_send"."entity_key", 'fields', "action_send"."fields")::text) <= 32768),
	CONSTRAINT "action_send_requester_check" CHECK (length("action_send"."requested_by") between 1 and 256 and "action_send"."requested_by_kind" in ('person','service_account')),
	CONSTRAINT "action_send_state_check" CHECK (("action_send"."status" = 'pending' and "action_send"."reason" is null and "action_send"."started_at" is null and "action_send"."finished_at" is null) or ("action_send"."status" = 'sending' and "action_send"."reason" is null and "action_send"."started_at" is not null and "action_send"."finished_at" is null) or ("action_send"."status" = 'done' and "action_send"."reason" is null and "action_send"."started_at" is not null and "action_send"."finished_at" is not null) or ("action_send"."status" = 'failed' and "action_send"."reason" is not null and "action_send"."finished_at" is not null)),
	CONSTRAINT "action_send_reason_check" CHECK ("action_send"."reason" is null or "action_send"."reason" in ('grant_expired','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed')),
	CONSTRAINT "action_send_times_check" CHECK (isfinite("action_send"."requested_at") and ("action_send"."started_at" is null or (isfinite("action_send"."started_at") and "action_send"."started_at" >= "action_send"."requested_at")) and ("action_send"."finished_at" is null or (isfinite("action_send"."finished_at") and "action_send"."finished_at" >= coalesce("action_send"."started_at", "action_send"."requested_at")))),
	CONSTRAINT "action_send_operation_digest_check" CHECK ("operation_digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "action_send_digest_check" CHECK ("action_send"."body_digest" = encode(sha256(convert_to(jsonb_build_object('action',"action_send"."action",'entity_key', "action_send"."entity_key", 'fields', "action_send"."fields")::text, 'UTF8')), 'hex'))
);
--> statement-breakpoint
CREATE TABLE "action_send_grant" (
	"send_id" uuid PRIMARY KEY NOT NULL,
	"connection" text NOT NULL,
	"operation" text NOT NULL,
	"body_digest" text NOT NULL,
	"operation_digest" text NOT NULL,
	"audit_id" bigint NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "action_send_grant_expiry_check" CHECK (isfinite("action_send_grant"."issued_at") and "action_send_grant"."expires_at" > "action_send_grant"."issued_at" and "action_send_grant"."expires_at" <= "action_send_grant"."issued_at" + interval '600 seconds' and ("action_send_grant"."consumed_at" is null or ("action_send_grant"."consumed_at" >= "action_send_grant"."issued_at" and "action_send_grant"."consumed_at" < "action_send_grant"."expires_at")))
);
--> statement-breakpoint
ALTER TABLE "action_send_grant" ADD CONSTRAINT "action_send_grant_audit_id_audit_event_id_fk" FOREIGN KEY ("audit_id") REFERENCES "public"."audit_event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_send_grant" ADD CONSTRAINT "action_send_grant_binding_fk" FOREIGN KEY ("send_id","connection","operation","body_digest","operation_digest") REFERENCES "public"."action_send"("id","connection","operation","body_digest","operation_digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "action_send_pending_idx" ON "action_send" USING btree ("requested_at") WHERE "action_send"."status" = 'pending';--> statement-breakpoint
-- The API issues authority; only the isolated uid-1003 lane consumes it.
revoke all on public.action_send,public.action_send_grant from public,api_rw,jobs_rw,sync_grant_consumer,sync_result_writer,backup_reader;
grant select(id,action,requested_by,requested_by_kind,status,reason,requested_at,started_at,finished_at) on public.action_send to api_rw;
grant select on public.action_send,public.action_send_grant to backup_reader;
create view public.action_send_pending with (security_barrier=true) as
  select *,jsonb_build_object('action',action,'entity_key',entity_key,'fields',fields)::text as body
  from public.action_send where status='pending';
revoke all on public.action_send_pending from public;
grant select on public.action_send_pending to sync_grant_consumer;
--> statement-breakpoint
create function public.action_send_enqueue(action_name text,connection_name text,operation_name text,
  entity text,checked_fields jsonb,caller_kind text,caller_id text,caller_roles text[],caller_via text,
  caller_client text,caller_session text,request uuid,dataset_name text,declared_fields jsonb,declared_operation_digest text) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare send uuid; event bigint; observed timestamptz; digest text; problem jsonb;
begin
  observed=clock_timestamp();
  send=gen_random_uuid();
  digest=encode(sha256(convert_to(jsonb_build_object('action',action_name,'entity_key',entity,'fields',checked_fields)::text,'UTF8')),'hex');
  insert into public.audit_event(at,principal_kind,principal_id,roles,via,client_id,session_id,request_id,
    action,resource_kind,resource_id,decision,dataset,status)
    values(observed,caller_kind,caller_id,caller_roles,caller_via,caller_client,caller_session,request,
      'run','action',action_name,'allow',dataset_name,'pending') returning id into event;
  problem=public.declared_fields_problem(action_name,declared_fields,checked_fields);
  if problem is not null then perform public.record_refuse(problem); end if;
  insert into public.action_send(id,action,connection,operation,entity_key,fields,requested_by,requested_by_kind,requested_at,body_digest,operation_digest)
    values(send,action_name,connection_name,operation_name,entity,checked_fields,caller_id,caller_kind,observed,digest,declared_operation_digest);
  insert into public.action_send_grant(send_id,connection,operation,body_digest,operation_digest,audit_id,issued_at,expires_at)
    values(send,connection_name,operation_name,digest,declared_operation_digest,event,observed,observed+interval '600 seconds');
  perform pg_notify('action_send',send::text);
  return send;
end $$;
revoke all on function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text) from public;
grant execute on function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text) to api_rw;
--> statement-breakpoint
-- Consumers supply the binding they actually intend to send. No retry can take it again.
create function public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text) returns public.action_send
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare pending public.action_send; authorized public.action_send_grant; observed timestamptz;
begin
  select * into pending from public.action_send where id=send and status='pending' for update;
  if not found then return null; end if;
  select * into authorized from public.action_send_grant where send_id=send for update;
  observed=clock_timestamp();
  if not found or authorized.consumed_at is not null or
    (authorized.connection,authorized.operation,authorized.body_digest,authorized.operation_digest) is distinct from (connection_name,operation_name,digest,expected_operation_digest) then
    return null;
  end if;
  if authorized.expires_at <= observed then
    update public.action_send set status='failed',reason='grant_expired',finished_at=observed where id=send;
    return null;
  end if;
  update public.action_send_grant set consumed_at=observed where send_id=send;
  update public.action_send set status='sending',started_at=observed where id=send returning * into pending;
  return pending;
end $$;
revoke all on function public.action_send_take(uuid,text,text,text,text) from public;
grant execute on function public.action_send_take(uuid,text,text,text,text) to sync_grant_consumer;
--> statement-breakpoint
create function public.action_send_finish(send uuid,result text,failure_reason text) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if result not in ('done','failed') or result is null then raise check_violation; end if;
  update public.action_send set status=result,reason=failure_reason,finished_at=clock_timestamp()
    where id=send and status='sending' and exists(select from public.action_send_grant where send_id=send and consumed_at is not null);
  if not found then raise no_data_found; end if;
end $$;
revoke all on function public.action_send_finish(uuid,text,text) from public;
grant execute on function public.action_send_finish(uuid,text,text) to sync_grant_consumer;
