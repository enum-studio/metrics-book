CREATE TABLE "alert_check" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"datasets" text[] NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"finished_at" timestamp with time zone,
	"evaluated" integer DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "alert_check_run_id_unique" UNIQUE("run_id"),
	CONSTRAINT "alert_check_status" CHECK ("alert_check"."status" in ('pending','passed','failed')),
	CONSTRAINT "alert_check_finished" CHECK (("alert_check"."status"='pending') = ("alert_check"."finished_at" is null)),
	CONSTRAINT "alert_check_counts" CHECK ("alert_check"."evaluated">=0 and "alert_check"."failures">=0),
	CONSTRAINT "alert_check_datasets" CHECK (cardinality("alert_check"."datasets") <= 1000 and array_position("alert_check"."datasets",null) is null)
);
--> statement-breakpoint
CREATE TABLE "alert_follow_up" (
	"rule" text NOT NULL,
	"period" date NOT NULL,
	"group" jsonb NOT NULL,
	"record_id" uuid NOT NULL,
	CONSTRAINT "alert_follow_up_rule_period_group_pk" PRIMARY KEY("rule","period","group")
);
--> statement-breakpoint
CREATE TABLE "notification" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"recipient_user_id" text NOT NULL,
	"rule" text NOT NULL,
	"severity" text NOT NULL,
	"metric" text NOT NULL,
	"period" date NOT NULL,
	"group" jsonb NOT NULL,
	"value" numeric,
	"change" numeric,
	"withheld" boolean NOT NULL,
	"link" text NOT NULL,
	"follow_up" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "notification_once" UNIQUE("recipient_user_id","rule","period","group"),
	CONSTRAINT "notification_severity" CHECK ("notification"."severity" in ('info','warning','critical')),
	CONSTRAINT "notification_group" CHECK (jsonb_typeof("notification"."group")='object' and octet_length("notification"."group"::text)<=65536),
	CONSTRAINT "notification_withheld" CHECK (not "notification"."withheld" or ("notification"."value" is null and "notification"."change" is null and "notification"."group"='{}'::jsonb and "notification"."follow_up" is null)),
	CONSTRAINT "notification_link" CHECK ("notification"."link" ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$')
);
--> statement-breakpoint
ALTER TABLE "audit_event" DROP CONSTRAINT "audit_event_via_check";--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "preview_actor_id" text;--> statement-breakpoint
ALTER TABLE "alert_check" ADD CONSTRAINT "alert_check_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_follow_up" ADD CONSTRAINT "alert_follow_up_record_id_record_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."record"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_recipient_user_id_user_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_follow_up_record_id_fk" FOREIGN KEY ("follow_up") REFERENCES "public"."record"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_preview_actor_id_user_id_fk" FOREIGN KEY ("preview_actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_preview_actor_check" CHECK (("audit_event"."via" = 'alert_test') = ("audit_event"."preview_actor_id" is not null));--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_via_check" CHECK ("audit_event"."via" in ('browser', 'mcp', 'api', 'cli', 'download_link', 'web', 'alert_check', 'alert_test'));--> statement-breakpoint
ALTER TABLE "service_account" ADD CONSTRAINT "service_account_alerts_reserved" CHECK ("service_account"."name" <> 'alerts');
--> statement-breakpoint
create or replace function public.record_apply(principal_kind text,principal_id text,principal_roles text[],channel text,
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

--> statement-breakpoint
-- The jobs lane can request checks, never evaluate rules or write their results.
create function public.alert_check_enqueue(source_run uuid, refreshed text[]) returns uuid
language plpgsql security definer set search_path=pg_catalog,public as $$
declare result uuid;
begin
  if not exists(select from public.run r where r.id=source_run and r.trigger<>'bench'
    and exists(select from public.run_step s where s.run_id=r.id and s.kind='publish' and s.name='publish' and s.status='passed')) then
    raise exception 'A recorded publish is required' using errcode='23514',constraint='alert_check_publish';
  end if;
  insert into public.alert_check(run_id,datasets) values(source_run,refreshed)
    on conflict(run_id) do update set run_id=excluded.run_id returning id into result;
  perform pg_notify('alert_check',result::text);
  return result;
end $$;
revoke all on function public.alert_check_enqueue(uuid,text[]) from public;
grant execute on function public.alert_check_enqueue(uuid,text[]) to jobs_rw;
grant select on public.alert_check to api_rw;
grant update(status,finished_at,evaluated,failures) on public.alert_check to api_rw;
grant select on public.notification,public.alert_follow_up to api_rw;
--> statement-breakpoint
create function public.notification_apply(check_id uuid,recipient text,item jsonb) returns uuid
language plpgsql security definer set search_path=pg_catalog,public as $$
declare result uuid;
begin
  if not exists(select from public.alert_check where id=check_id and status='pending') then raise insufficient_privilege; end if;
  insert into public.notification(recipient_user_id,rule,severity,metric,period,"group",value,change,withheld,link,follow_up)
    values(recipient,item->>'rule',item->>'severity',item->>'metric',(item->>'period')::date,item->'group',
      (item->>'value')::numeric,(item->>'change')::numeric,(item->>'withheld')::boolean,item->>'link',null)
    on conflict on constraint notification_once do nothing returning id into result;
  if result is not null then
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,request_id,action,resource_kind,resource_id,decision,status)
      values('person',recipient,'{}','alert_check',check_id::text,check_id,'notify','notification',result::text,'allow','ok');
  end if;
  return result;
end $$;
revoke all on function public.notification_apply(uuid,text,jsonb) from public;
grant execute on function public.notification_apply(uuid,text,jsonb) to api_rw;
--> statement-breakpoint
create function public.notification_attach_follow_up(check_id uuid,target uuid,follow_up_id uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
declare recipient text;
begin
  if not exists(select from public.alert_check where id=check_id and status='pending') then raise insufficient_privilege; end if;
  update public.notification n set follow_up=follow_up_id
    where n.id=target and not n.withheld and n.follow_up is null
      and exists(select from public.audit_event a where a.resource_kind='notification' and a.resource_id=n.id::text
        and a.action='notify' and a.request_id=check_id and a.client_id=check_id::text)
      and exists(select from public.alert_follow_up f where f.record_id=follow_up_id and f.rule=n.rule and f.period=n.period and f."group"=n."group")
    returning n.recipient_user_id into recipient;
  if not found then return false; end if;
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,request_id,action,resource_kind,resource_id,decision,status)
    values('person',recipient,'{}','alert_check',check_id::text,check_id,'attach_follow_up','notification',target::text,'allow','ok');
  return true;
end $$;
revoke all on function public.notification_attach_follow_up(uuid,uuid,uuid) from public;
grant execute on function public.notification_attach_follow_up(uuid,uuid,uuid) to api_rw;
--> statement-breakpoint
create function public.notification_read(recipient text,target uuid,request uuid,channel text,principal_roles text[]) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  update public.notification set read_at=coalesce(read_at,clock_timestamp()) where recipient_user_id=recipient and ((target is null and read_at is null) or id=target);
  if not found and target is not null then return false; end if;
  insert into public.audit_event(principal_kind,principal_id,roles,via,request_id,action,resource_kind,resource_id,decision,status)
    values('person',recipient,principal_roles,channel,request,case when target is null then 'read_all' else 'read' end,
      case when target is null then 'notifications' else 'notification' end,coalesce(target::text,recipient),'allow','ok');
  return true;
end $$;
revoke all on function public.notification_read(text,uuid,uuid,text,text[]) from public;
grant execute on function public.notification_read(text,uuid,uuid,text,text[]) to api_rw;
--> statement-breakpoint
create function public.alert_follow_up_apply(check_id uuid,rule_name text,period_date date,group_values jsonb,type_name text,metric_name text,owner_id text,allowed boolean) returns uuid
language plpgsql security definer set search_path=pg_catalog,public as $$
declare result uuid; applied jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(rule_name,period_date,group_values)::text,0));
  select record_id into result from public.alert_follow_up where rule=rule_name and period=period_date and "group"=group_values;
  if found then return result; end if;
  applied=public.record_apply('service_account','alerts',array['alerts'],'alert_check',null,'alert_check',check_id::text,
    check_id,case when allowed then 'allow' else 'deny' end,'create',type_name,null,
    jsonb_build_object('attach_metric',metric_name,'attach_from',period_date,'attach_to',case when (select attach->>'date' from public.record_type where name=type_name)='range' then period_date end),jsonb_build_object('status','open','assignee',owner_id));
  if applied is null then return null; end if;
  result=(applied->>'id')::uuid;
  insert into public.alert_follow_up values(rule_name,period_date,group_values,result);
  return result;
end $$;
revoke all on function public.alert_follow_up_apply(uuid,text,date,jsonb,text,text,text,boolean) from public;
grant execute on function public.alert_follow_up_apply(uuid,text,date,jsonb,text,text,text,boolean) to api_rw;
