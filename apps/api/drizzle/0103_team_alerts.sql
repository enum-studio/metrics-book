CREATE TABLE "team_alert_change" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "team_alert_change_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"rule_id" uuid NOT NULL,
	"role" text NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_alert_change_action" CHECK ("team_alert_change"."action" in ('create','update','pause','resume','delete')),
	CONSTRAINT "team_alert_change_snapshots" CHECK (("team_alert_change"."before" is null or octet_length("team_alert_change"."before"::text)<=2048) and ("team_alert_change"."after" is null or octet_length("team_alert_change"."after"::text)<=2048))
);
--> statement-breakpoint
CREATE TABLE "team_alert_editor" (
	"role" text NOT NULL,
	"user_id" text NOT NULL,
	"added_by" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_alert_editor_role_user_id_pk" PRIMARY KEY("role","user_id"),
	CONSTRAINT "team_alert_editor_role" CHECK ("team_alert_editor"."role" ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
CREATE TABLE "team_alert_editor_set" (
	"role" text PRIMARY KEY NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_alert_editor_set_role" CHECK ("team_alert_editor_set"."role" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "team_alert_editor_set_revision" CHECK ("team_alert_editor_set"."revision">0)
);
--> statement-breakpoint
CREATE TABLE "team_alert_mute" (
	"rule_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"muted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_alert_mute_rule_id_user_id_pk" PRIMARY KEY("rule_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "team_alert_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"role" text NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"label" text NOT NULL,
	"metric" text NOT NULL,
	"condition" jsonb NOT NULL,
	"grain" text NOT NULL,
	"severity" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_alert_rule_role" CHECK ("team_alert_rule"."role" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "team_alert_rule_label" CHECK (char_length("team_alert_rule"."label") >= 1 and char_length("team_alert_rule"."label") <= 120 and btrim("team_alert_rule"."label")="team_alert_rule"."label" and "team_alert_rule"."label" !~ '[[:cntrl:]]'),
	CONSTRAINT "team_alert_rule_metric" CHECK ("team_alert_rule"."metric" ~ '^[A-Za-z_][A-Za-z0-9_]*[.][A-Za-z_][A-Za-z0-9_]*$' and octet_length("team_alert_rule"."metric")<=256),
	CONSTRAINT "team_alert_rule_grain" CHECK ("team_alert_rule"."grain" in ('day','week','month')),
	CONSTRAINT "team_alert_rule_severity" CHECK ("team_alert_rule"."severity" in ('info','warning','critical')),
	CONSTRAINT "team_alert_rule_condition" CHECK (octet_length("team_alert_rule"."condition"::text)<=256 and (
      (jsonb_typeof("team_alert_rule"."condition"->'above')='number' and "team_alert_rule"."condition"=jsonb_build_object('above',"team_alert_rule"."condition"->'above')) or
      (jsonb_typeof("team_alert_rule"."condition"->'below')='number' and "team_alert_rule"."condition"=jsonb_build_object('below',"team_alert_rule"."condition"->'below')) or
      (jsonb_typeof("team_alert_rule"."condition"->'change')='string' and "team_alert_rule"."condition"->>'change' ~ '^[+±-][0-9]+([.][0-9]+)?%$' and
      "team_alert_rule"."condition"->>'against' in ('prior_period','prior_year') and
      "team_alert_rule"."condition"=jsonb_build_object('change',"team_alert_rule"."condition"->'change','against',"team_alert_rule"."condition"->'against'))
    ) is true)
);
--> statement-breakpoint
ALTER TABLE "alert_check" DROP CONSTRAINT "alert_check_source";--> statement-breakpoint
ALTER TABLE "alert_check" ADD COLUMN "team_rule_id" uuid;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "team_rule_id" uuid;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "team_alert_label" text;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "team_alert_revision" uuid;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "team_role" text;--> statement-breakpoint
ALTER TABLE "team_alert_editor" ADD CONSTRAINT "team_alert_editor_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_alert_mute" ADD CONSTRAINT "team_alert_mute_rule_id_team_alert_rule_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."team_alert_rule"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_alert_mute" ADD CONSTRAINT "team_alert_mute_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_alert_change_rule" ON "team_alert_change" USING btree ("rule_id","id");--> statement-breakpoint
CREATE INDEX "team_alert_rule_role" ON "team_alert_rule" USING btree ("role");--> statement-breakpoint
ALTER TABLE "alert_check" ADD CONSTRAINT "alert_check_team_rule_id_team_alert_rule_id_fk" FOREIGN KEY ("team_rule_id") REFERENCES "public"."team_alert_rule"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_check" ADD CONSTRAINT "alert_check_team_rule_id_unique" UNIQUE("team_rule_id");--> statement-breakpoint
ALTER TABLE "alert_check" ADD CONSTRAINT "alert_check_source" CHECK (num_nonnulls("alert_check"."run_id","alert_check"."personal_rule_id","alert_check"."team_rule_id")=1);--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_team_scope" CHECK (("notification"."team_rule_id" is null and "notification"."team_alert_label" is null and "notification"."team_alert_revision" is null and "notification"."team_role" is null) or ("notification"."team_rule_id" is not null and "notification"."team_alert_label" is not null and "notification"."team_alert_revision" is not null and "notification"."team_role" is not null and "notification"."personal_rule_id" is null and "notification"."rule"='team_'||replace("notification"."team_rule_id"::text,'-','') and char_length("notification"."team_alert_label") >= 1 and char_length("notification"."team_alert_label") <= 120 and "notification"."follow_up" is null));--> statement-breakpoint
revoke all on public.team_alert_rule,public.team_alert_change,public.team_alert_mute,public.team_alert_editor,public.team_alert_editor_set from public,api_rw,jobs_rw,audit_writer,sync_grant_consumer;
grant select on public.team_alert_rule,public.team_alert_change,public.team_alert_mute,public.team_alert_editor,public.team_alert_editor_set to api_rw,backup_reader;
grant select,insert,update,delete on public.team_alert_editor,public.team_alert_editor_set to access_owner;
--> statement-breakpoint
-- Resolve identity-derived memberships once, shared by curation and alert reads.
create function public.team_alert_people(teams text[]) returns table(role text,id text,name text,email text,editor boolean)
language sql stable set search_path=pg_catalog,public as $$
  with people as materialized (select u.id,u.name,u.email,public.access_person(u.id)->'roles' as roles from public."user" u where not u.banned)
  select team,p.id,p.name,p.email,exists(select from public.team_alert_editor e where e.role=team and e.user_id=p.id)
    from people p cross join unnest(teams) team where p.roles ? team
$$;
revoke all on function public.team_alert_people(text[]) from public;
grant execute on function public.team_alert_people(text[]) to api_rw,access_owner;
create function public.team_alert_action(prior jsonb,changed jsonb) returns text
language sql immutable set search_path=pg_catalog,public as $$
  select case when prior=changed then 'none' when prior-'enabled'=changed-'enabled'
    then case when (changed->>'enabled')::boolean then 'resume' else 'pause' end else 'update' end
$$;
revoke all on function public.team_alert_action(jsonb,jsonb) from public;
grant execute on function public.team_alert_action(jsonb,jsonb) to api_rw;
--> statement-breakpoint
ALTER TABLE "audit_event" DROP CONSTRAINT "audit_event_principal_kind_check";
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_principal_kind_check" CHECK ("audit_event"."principal_kind" in ('person', 'service_account', 'anonymous', 'system'));
create or replace function public.access_audit_guard() returns trigger
language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if current_user <> 'access_owner' and (
    starts_with(new.action,'access_') or starts_with(new.action,'impersonation_') or new.principal_kind='system'
    or new.actor_person_id is not null or new.actor_session_id is not null or new.impersonation_id is not null
  ) then raise exception 'Reserved access evidence' using errcode='42501'; end if;
  -- The refusal definers run as access_owner and copy the caller's principal type
  -- into principal_kind, so the owner exemption above must not admit 'system' for them.
  if new.principal_kind='system' and new.action <> 'access_alert_editors_remove'
    then raise exception 'Reserved system evidence' using errcode='42501'; end if;
  if current_user <> 'migrator' and starts_with(new.action,'team_alert_') and new.action <> 'team_alert_decision'
    then raise exception 'Reserved team alert evidence' using errcode='42501'; end if;
  return new;
end $$;
--> statement-breakpoint
create function public.team_alert_snapshot(rule public.team_alert_rule) returns jsonb
language sql immutable set search_path=pg_catalog,public as $$
  select jsonb_build_object('label',rule.label,'metric',rule.metric,'condition',rule.condition,'grain',rule.grain,'severity',rule.severity,'enabled',rule.enabled)
$$;
revoke all on function public.team_alert_snapshot(public.team_alert_rule) from public;
grant execute on function public.team_alert_snapshot(public.team_alert_rule) to api_rw;
--> statement-breakpoint
create function public.team_alert_rule_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  perform from public.team_alert_editor_set where role=new.role for update;
  perform pg_advisory_xact_lock(hashtextextended('team_alert_rule:'||new.role,0));
  if tg_op='INSERT' and (select count(*) from public.team_alert_rule where role=new.role)>=32 then
    raise exception 'At most 32 team alerts' using errcode='23514',constraint='team_alert_rule_limit',detail=(select count(*)::text from public.team_alert_rule where role=new.role);
  elsif tg_op='UPDATE' and public.team_alert_snapshot(new) is distinct from public.team_alert_snapshot(old) then
    new.revision=gen_random_uuid();
  end if;
  return new;
end $$;
revoke all on function public.team_alert_rule_guard() from public;
create trigger team_alert_rule_guard before insert or update on public.team_alert_rule for each row execute function public.team_alert_rule_guard();
--> statement-breakpoint
create function public.team_alert_editor_cap() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if (select count(*) from public.team_alert_editor where role=new.role)>20 then
    raise exception 'At most 20 editors' using errcode='23514',constraint='team_alert_editor_limit';
  end if;
  return null;
end $$;
revoke all on function public.team_alert_editor_cap() from public;
create trigger team_alert_editor_cap after insert or update on public.team_alert_editor for each row execute function public.team_alert_editor_cap();
set local role access_owner;
grant execute on function public.access_write_lock() to migrator;
reset role;
create trigger access_state_first before insert or update or delete on public.team_alert_editor for each statement execute function public.access_write_lock();
create trigger access_state_first before insert or update or delete on public.team_alert_editor_set for each statement execute function public.access_write_lock();
set local role access_owner;
revoke execute on function public.access_write_lock() from migrator;
reset role;
--> statement-breakpoint
create function public.alert_editors_apply(person_id text,session_id text,channel text,client text,request uuid,change jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare team text=change->>'role'; prior jsonb; result jsonb; person text; current_revision bigint;
begin
  perform public.lock_access_state();
  if channel not in ('web','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned)
    or exists(select from public.access_impersonation where target_session_id=session_id)
    or not (public.access_person(person_id)->'roles' ? 'admin') then
    raise exception 'Live original admin session required' using errcode='42501',constraint='curation_person_check'; end if;
  select revision into current_revision from public.team_alert_editor_set where role=team for update;
  if current_revision is null and not exists(select from public.team_alert_people(array[team])) then
    raise exception 'Unknown team' using errcode='23514',constraint='team_alert_editor_unknown_team'; end if;
  if change->>'revision' is distinct from coalesce(current_revision,0)::text then
    raise exception 'Revision changed' using errcode='23514',constraint='team_alert_editor_revision'; end if;
  prior=jsonb_build_object('role',team,'revision',coalesce(current_revision,0)::text,'people',
    coalesce((select jsonb_agg(user_id order by user_id) from public.team_alert_editor where role=team),'[]'::jsonb));
  insert into public.team_alert_editor_set(role,updated_by) values(team,person_id)
    on conflict(role) do update set revision=team_alert_editor_set.revision+1,updated_by=person_id,updated_at=clock_timestamp();
  delete from public.team_alert_editor where role=team;
  for person in select jsonb_array_elements_text(change->'people') loop
    if not coalesce(public.access_person(person)->'roles' ? team,false) then
      raise exception 'Editor must belong to team' using errcode='23514',constraint='team_alert_editor_not_member'; end if;
    insert into public.team_alert_editor(role,user_id,added_by) values(team,person,person_id);
  end loop;
  result=jsonb_build_object('role',team,'revision',(coalesce(current_revision,0)+1)::text,'people',
    coalesce((select jsonb_agg(user_id order by user_id) from public.team_alert_editor where role=team),'[]'::jsonb));
  perform public.access_event(person_id,session_id,channel,client,request,'access_alert_editors_set',team,'allow','ok',prior,result);
  return jsonb_build_object('before',prior,'after',result);
end $$;
revoke all on function public.alert_editors_apply(text,text,text,text,uuid,jsonb) from public;
grant create on schema public to access_owner;
alter function public.alert_editors_apply(text,text,text,text,uuid,jsonb) owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.alert_editors_apply(text,text,text,text,uuid,jsonb) to api_rw;
reset role;
--> statement-breakpoint
create function public.team_alert_editor_departure() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
declare removed public.team_alert_editor;
begin
  for removed in select e.* from public.team_alert_editor e
    where not coalesce(public.access_person(e.user_id)->'roles' ? e.role,false) loop
    delete from public.team_alert_editor where role=removed.role and user_id=removed.user_id;
    update public.team_alert_editor_set set revision=revision+1,updated_at=clock_timestamp() where role=removed.role;
    insert into public.audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,"before")
      values('system','team_alert_editor_cleanup','api',gen_random_uuid(),'access_alert_editors_remove','team_alert_editor',removed.role,'allow','membership_ended',to_jsonb(removed));
  end loop;
  return null;
end $$;
revoke all on function public.team_alert_editor_departure() from public;
grant create on schema public to access_owner;
alter function public.team_alert_editor_departure() owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.team_alert_editor_departure() to migrator;
-- The existing migrator-owned delivery functions resolve current memberships.
grant execute on function public.access_person(text) to migrator;
reset role;
create trigger team_alert_editor_departure after insert or update or delete on public.access_assignment for each statement execute function public.team_alert_editor_departure();
create trigger team_alert_editor_identity_departure after update of groups,email,provider,domain_verified,email_verified_at_sign_in,banned on public."user" for each statement execute function public.team_alert_editor_departure();
set local role access_owner;
revoke execute on function public.team_alert_editor_departure() from migrator;
reset role;
--> statement-breakpoint
create function public.team_alert_apply(person_id text,session_id text,channel text,client text,request uuid,change jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare team text=change->>'role'; operation text=change->>'kind'; prior public.team_alert_rule; result public.team_alert_rule;
begin
  -- Access first, then editor set, rule, settings. Delivery takes the same order.
  perform from public.access_state where id for share;
  perform from public.team_alert_editor_set where role=team for update;
  if channel not in ('browser','api','cli','mcp') or not exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned and s.impersonated_by is null)
    or exists(select from public.access_impersonation where target_session_id=session_id) then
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
create function public.team_alert_mute_apply(person_id text,session_id text,channel text,client text,request uuid,target uuid,muted boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare rule public.team_alert_rule;
begin
  perform from public.access_state where id for share;
  select * into rule from public.team_alert_rule where id=target for update;
  if not found or not coalesce(public.access_person(person_id)->'roles' ? rule.role,false) then raise no_data_found; end if;
  if channel not in ('browser','api','cli','mcp') or not exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned and s.impersonated_by is null)
    or exists(select from public.access_impersonation where target_session_id=session_id) then raise insufficient_privilege; end if;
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

--> statement-breakpoint
create function public.team_alert_rule_enqueue() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if not new.enabled then
    delete from public.alert_check where team_rule_id=new.id;
    return new;
  end if;
  if tg_op='UPDATE' and new.revision=old.revision then return new; end if;
  insert into public.alert_check(id,team_rule_id,datasets)
    values(gen_random_uuid(),new.id,array[split_part(new.metric,'.',1)])
  on conflict(team_rule_id) do update set id=excluded.id,datasets=excluded.datasets,
    status='pending',requested_at=excluded.requested_at,finished_at=null,evaluated=0,failures=0;
  perform pg_notify('alert_check','');
  return new;
end $$;
revoke all on function public.team_alert_rule_enqueue() from public;
create trigger team_alert_rule_enqueue after insert or update on public.team_alert_rule
  for each row execute function public.team_alert_rule_enqueue();

--> statement-breakpoint
create or replace function public.notification_apply(check_id uuid,recipient text,item jsonb) returns uuid
language plpgsql security definer set search_path=pg_catalog,public as $$
declare result uuid; generation uuid; target uuid; personal public.personal_alert_rule; team public.team_alert_rule; team_target uuid;
begin
  perform from public.access_state where id for share;
  if item->>'team_rule_id' is not null then
    if item->>'personal_rule_id' is not null then return null; end if;
    select r.* into team from public.team_alert_rule r join public."user" u on u.id=recipient
      where r.id=(item->>'team_rule_id')::uuid and r.enabled and r.revision=(item->>'team_alert_revision')::uuid
        and r.metric=item->>'metric' and r.severity=item->>'severity' and not u.banned
        and public.access_person(recipient)->'roles' ? r.role
        and not exists(select from public.team_alert_mute m where m.rule_id=r.id and m.user_id=recipient)
        and item->>'rule'='team_'||replace(r.id::text,'-','') for share of r;
    if not found then return null; end if;
  elsif item->>'rule' ~ '^team_' then return null;
  end if;
  if item->>'personal_rule_id' is not null then
    select r.* into personal from public.personal_alert_rule r
      join public."user" u on u.id=r.user_id
      where r.id=(item->>'personal_rule_id')::uuid and r.user_id=recipient
        and r.revision=(item->>'personal_alert_revision')::uuid and r.enabled
        and not u.banned and r.metric=item->>'metric' and r.severity=item->>'severity'
        and item->>'rule'='personal_'||replace(r.id::text,'-','')
      for share of r;
    if not found then return null; end if;
  elsif item->>'rule' ~ '^personal_[0-9a-f]{32}$' then
    return null;
  end if;
  select personal_rule_id,team_rule_id into target,team_target from public.alert_check where id=check_id and status='pending'
    and (team.id is null or split_part(team.metric,'.',1)=any(datasets))
    and (personal.id is null or split_part(personal.metric,'.',1)=any(datasets));
  if not found then raise insufficient_privilege; end if;
  if target is not null and target is distinct from personal.id then return null; end if;
  if team_target is not null and team_target is distinct from team.id then return null; end if;
  select c.id into generation from (
    select id from public.catalog_sync where status='passed' order by started_at desc,id desc limit 1
  ) c join public.catalog_node n on n.id='metric:'||(item->>'metric') and n.kind='metric'
  join public.catalog_node d on d.id='dataset:'||n.dataset and d.kind='dataset'
    where c.id=(item->>'catalog_sync_id')::uuid and d.attrs->>'semantic_source_digest' ~ '^[0-9a-f]{64}$'
      and d.attrs->>'semantic_source_digest'=item->>'semantic_source_digest'
      and (d.attrs->'row_scoped'='false'::jsonb or (
        d.attrs->'row_scoped'='true'::jsonb and (item->>'withheld')::boolean
        and item->>'row_scope_subject'=recipient
      ))
      and not exists (
        select from unnest(n.datasets) dep(name)
        left join public.catalog_node p on p.id='dataset:'||dep.name and p.kind='dataset'
        where dep.name<>n.dataset and p.attrs->'row_scoped' is distinct from 'false'::jsonb
      );
  if generation is null then return null; end if;
  insert into public.notification(recipient_user_id,rule,severity,metric,period,"group",value,change,withheld,link,follow_up,catalog_sync_id,semantic_source_digest,personal_rule_id,personal_alert_label,personal_alert_revision,team_rule_id,team_alert_label,team_alert_revision,team_role,unmasked_tags)
    values(recipient,item->>'rule',item->>'severity',item->>'metric',(item->>'period')::date,item->'group',
      (item->>'value')::numeric,(item->>'change')::numeric,(item->>'withheld')::boolean,item->>'link',null,
      generation,item->>'semantic_source_digest',personal.id,personal.label,personal.revision,team.id,team.label,team.revision,team.role,
      array(select distinct tag from jsonb_array_elements_text(coalesce(item->'unmasked_tags','[]'::jsonb)) tag order by tag))
    on conflict on constraint notification_once do nothing returning id into result;
  if result is not null then
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,request_id,action,resource_kind,resource_id,decision,status)
      values('person',recipient,'{}','alert_check',check_id::text,check_id,'notify','notification',result::text,'allow','ok');
  end if;
  return result;
end $$;
--> statement-breakpoint
create or replace function public.notification_delivery_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare first_delivery public.notification_delivery; recipient text; handle uuid=gen_random_uuid(); claimed bigint;
  observed timestamptz=clock_timestamp(); setting public.notification_setting;
begin
  -- The dispatcher serializes this lane; a transaction lock also prevents two consumers.
  if not pg_try_advisory_xact_lock(hashtextextended('notification_delivery',0)) then return null; end if;
  update public.notification_delivery set status='failed',reason='sender_failed',review_pending=false,allowed_ids=null
    where status='sending' and attempted_at<observed-interval '1 minute';
  update public.notification_delivery d set status='failed',reason='channel_disabled'
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and s.user_id=n.recipient_user_id and d.status='pending' and not (coalesce(s.rule_channels->n.rule,to_jsonb(s.channels)) ? d.channel);
  update public.notification_delivery d set status='failed',reason='recipient_unavailable'
    from public.notification n join public."user" u on u.id=n.recipient_user_id
    where d.notification_id=n.id and d.status='pending' and u.banned;
  update public.notification_delivery d set status='failed',reason='recipient_unavailable'
    from public.notification n where d.notification_id=n.id and d.status='pending'
      and n.personal_rule_id is not null and not exists (
        select from public.personal_alert_rule p where p.id=n.personal_rule_id and p.user_id=n.recipient_user_id
      and p.enabled and p.revision=n.personal_alert_revision
      );
  update public.notification_delivery d set status='failed',reason='recipient_unavailable'
    from public.notification n where d.notification_id=n.id and d.status='pending' and n.team_rule_id is not null
      and not exists(select from public.team_alert_rule r where r.id=n.team_rule_id and r.enabled and r.revision=n.team_alert_revision
        and public.access_person(n.recipient_user_id)->'roles' ? r.role
        and not exists(select from public.team_alert_mute m where m.rule_id=r.id and m.user_id=n.recipient_user_id));
  -- A delayed scan must respect quiet hours at send time, not just enqueue time.
  update public.notification_delivery d set due_at=public.notification_due(
    row(s.user_id,s.channels,s.timezone,s.quiet_start,s.quiet_end,'off',s.digest_hour,s.rule_channels)::public.notification_setting,observed)
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and n.recipient_user_id=s.user_id and d.status='pending'
      and d.due_at<=observed and s.quiet_start is not null;
  -- A daily attempt consumes today's slot even if the sender fails or crashes.
  -- Historical batch keys are scheduling dates, not separate recovery messages.
  with attempted_today as materialized (
    select distinct n.recipient_user_id, d.channel
    from public.notification_delivery d
      join public.notification n on n.id=d.notification_id
      join public.notification_setting s on s.user_id=n.recipient_user_id
    where s.digest='daily' and d.attempted_at is not null
      and d.reason is distinct from 'channel_disabled'
      and d.batch_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      and (d.attempted_at at time zone s.timezone)::date=(observed at time zone s.timezone)::date
  )
  update public.notification_delivery d set due_at=public.notification_due(s,
    ((date_trunc('day',observed at time zone s.timezone)+interval '1 day')
      at time zone s.timezone)-interval '1 microsecond')
    from public.notification n join public.notification_setting s on s.user_id=n.recipient_user_id
      join attempted_today a on a.recipient_user_id=s.user_id
    where d.notification_id=n.id and d.channel=a.channel and d.status='pending' and d.due_at<=observed;
  select d.* into first_delivery from public.notification_delivery d where d.status='pending' and d.due_at<=observed
    order by d.due_at,d.notification_id for update skip locked limit 1;
  if not found then return null; end if;
  select n.recipient_user_id into recipient from public.notification n join public."user" u on u.id=n.recipient_user_id
    where n.id=first_delivery.notification_id and not u.banned;
  if recipient is null then
    update public.notification_delivery set status='failed',reason='recipient_unavailable' where notification_id=first_delivery.notification_id and channel=first_delivery.channel;
    return null;
  end if;
  select * into setting from public.notification_setting where user_id=recipient;
  update public.notification_delivery d set status='sending',attempted_at=observed,batch_id=handle,
    review_pending=(d.notification_id=first_delivery.notification_id),
    access_revision=case when d.notification_id=first_delivery.notification_id then
      (select revision from public.access_state where id) end,
    batch_key=case when setting.digest='daily' then (observed at time zone setting.timezone)::date::text else d.batch_key end
    from public.notification n where d.notification_id=n.id and d.status='pending' and d.channel=first_delivery.channel
      and (setting.digest='daily' or d.batch_key=first_delivery.batch_key) and n.recipient_user_id=recipient and d.due_at<=observed;
  get diagnostics claimed=row_count;
  return jsonb_build_object('batch_id',handle,'count',claimed);
end $$;
--> statement-breakpoint
create or replace function public.notification_delivery_release(handle uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare anchor public.notification_delivery; setting public.notification_setting; address text; items jsonb; reviewed_ids uuid[]; eligible_count bigint; current_revision bigint; observed timestamptz=clock_timestamp();
begin
  select revision into current_revision from public.access_state where id for share;
  select * into anchor from public.notification_delivery
    where batch_id=handle and status='sending' and allowed_ids is not null
      and attempted_at>observed-interval '10 seconds' for update;
  if not found then return null; end if;
  update public.notification_delivery set allowed_ids=null
    where notification_id=anchor.notification_id and channel=anchor.channel;
  -- Lock the definitions before settings so a concurrent pause or delete
  -- either precedes release or waits until this batch has consumed authority.
  perform from public.personal_alert_rule p
    join public.notification n on p.id=n.personal_rule_id
    join public.notification_delivery d on d.notification_id=n.id
    where d.batch_id=handle and d.status='sending'
    order by p.id for share of p;
  perform from public.team_alert_rule r join public.notification n on r.id=n.team_rule_id
    join public.notification_delivery d on d.notification_id=n.id
    where d.batch_id=handle and d.status='sending' order by r.id for share of r;
  update public.notification_delivery d set status='failed',reason='recipient_unavailable',review_pending=false,allowed_ids=null
    from public.notification n where d.notification_id=n.id and d.batch_id=handle and d.status='sending' and n.team_rule_id is not null
      and not exists(select from public.team_alert_rule r where r.id=n.team_rule_id and r.enabled and r.revision=n.team_alert_revision
        and public.access_person(n.recipient_user_id)->'roles' ? r.role
        and not exists(select from public.team_alert_mute m where m.rule_id=r.id and m.user_id=n.recipient_user_id));
  select s.* into setting from public.notification n join public.notification_setting s on s.user_id=n.recipient_user_id
    where n.id=anchor.notification_id for share of s;
  if not found then return null; end if;
  select u.email into address from public."user" u where u.id=setting.user_id and not u.banned;
  if not found then return null; end if;
  setting.digest='off';
  if public.notification_due(setting,observed)<>observed then return null; end if;
  -- Keep the same bounded group that the API considered for authorization.
  select array(select notification_id from public.notification_delivery
    where batch_id=handle and status='sending' order by notification_id limit 16)
    into reviewed_ids;
  -- A digest may contain multiple rules. Recheck every item, including the
  -- anchor, and still release the other items if the anchor was muted.
  update public.notification_delivery d set status='failed',reason='channel_disabled',review_pending=false,allowed_ids=null
    from public.notification n where n.id=d.notification_id and d.batch_id=handle and d.status='sending'
      and not (coalesce(setting.rule_channels->n.rule,to_jsonb(setting.channels)) ? d.channel);
  -- A personal alert outside the review window must wait for a fresh
  -- review. Leave it queued for the next digest rather than sending a
  -- link or adding to today's count without a recipient decision.
  update public.notification_delivery d set status='pending',attempted_at=null,
    batch_id=null,review_pending=false,allowed_ids=null,access_revision=null
    from public.notification n join public.personal_alert_rule p
      on p.id=n.personal_rule_id and p.user_id=n.recipient_user_id
        and p.enabled and p.revision=n.personal_alert_revision
    where d.notification_id=n.id and d.batch_id=handle and d.status='sending'
      and not (n.id=any(reviewed_ids));
  update public.notification_delivery d set status='pending',attempted_at=null,batch_id=null,review_pending=false,allowed_ids=null,access_revision=null
    from public.notification n where d.notification_id=n.id and d.batch_id=handle and d.status='sending'
      and n.team_rule_id is not null and not (n.id=any(reviewed_ids));
  -- A personal alert requires a current entitlement and source even for a
  -- link-only payload. Reject and count from the same catalog snapshot.
  with published_catalog as (
    select id from public.catalog_sync
      where status='passed' order by started_at desc,id desc limit 1
  ), rejected_personal as (
    update public.notification_delivery d
      set status='failed',reason='recipient_unavailable',review_pending=false,allowed_ids=null
      from public.notification n
      where n.id=d.notification_id and d.batch_id=handle and d.status='sending'
        and (n.personal_rule_id is not null or n.team_rule_id is not null) and (
          anchor.access_revision is distinct from current_revision
          or (not (n.id=any(anchor.allowed_ids)) and (n.personal_rule_id is not null or not n.withheld))
          or (n.personal_rule_id is not null and not exists (
            select from public.personal_alert_rule p where p.id=n.personal_rule_id
              and p.user_id=n.recipient_user_id and p.enabled and p.revision=n.personal_alert_revision
          ))
          or not exists (
            select from published_catalog c
              join public.catalog_node m on m.id='metric:'||n.metric and m.kind='metric'
              join public.catalog_node ds on ds.id='dataset:'||m.dataset and ds.kind='dataset'
              where c.id=n.catalog_sync_id and ds.attrs->>'semantic_source_digest'=n.semantic_source_digest
          )
        )
      returning d.notification_id
  )
  select jsonb_agg(
    case when n.catalog_sync_id=published_catalog.id and anchor.access_revision=current_revision and not n.withheld and n.id=any(anchor.allowed_ids)
      and exists (
        select from public.catalog_node m
        join public.catalog_node ds on ds.id='dataset:'||m.dataset and ds.kind='dataset'
        where m.id='metric:'||n.metric and m.kind='metric' and ds.attrs->>'semantic_source_digest'=n.semantic_source_digest
          and not exists (
            select from unnest(array_prepend(m.dataset,m.datasets)) dep(name)
            left join public.catalog_node p on p.id='dataset:'||dep.name and p.kind='dataset'
            where p.attrs->'row_scoped' is distinct from 'false'::jsonb
          )
      )
      and octet_length(coalesce(n.team_alert_label,n.personal_alert_label,n.rule))+octet_length(n.metric)+octet_length(n.link)+octet_length(n."group"::text)
        +coalesce(octet_length(n.value::text),0)+coalesce(octet_length(n.change::text),0)<=2000
    then jsonb_build_object('rule',coalesce(n.team_alert_label,n.personal_alert_label,n.rule),'severity',n.severity,'metric',n.metric,'period',n.period,
      'group',n."group",'value',n.value::text,'change',n.change::text,'withheld',false,'link',n.link)
    else jsonb_build_object('withheld',true,'link',case when octet_length(n.link)<=512 then n.link else '/inbox' end)
    end order by n.id) filter (where d.notification_id=any(reviewed_ids)),
    count(*) into items,eligible_count
    from public.notification_delivery d
    join public.notification n on n.id=d.notification_id
    left join published_catalog on true
    where d.batch_id=handle and d.status='sending'
      and not exists (select from rejected_personal r where r.notification_id=d.notification_id);
  if eligible_count=0 then return null; end if;
  -- Events outside the reviewed window contribute to the count only.
  return jsonb_build_object('email',address,'channel',anchor.channel,
    'items',coalesce(items,'[]'::jsonb),'count',eligible_count);
end $$;
