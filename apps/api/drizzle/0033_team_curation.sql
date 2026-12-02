-- Match the project format's Unicode whitespace, rather than the database locale.
create function public.curation_valid_heading(value text) returns boolean
language sql immutable strict set search_path=pg_catalog,public as $$
  select length(value) between 1 and 80 and value !~ '[[:cntrl:]]' and exists(
    select from pg_catalog.regexp_split_to_table(value,'') as letters(letter)
    where not public.access_has_space(letter))
$$;
revoke all on function public.curation_valid_heading(text) from public;
grant execute on function public.curation_valid_heading(text) to access_owner;
--> statement-breakpoint
CREATE TABLE "team_home" (
	"role" text PRIMARY KEY NOT NULL,
	"heading" text,
	"revision" bigint DEFAULT 1 NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "team_home_role_check" CHECK ("team_home"."role" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "team_home_heading_check" CHECK ("team_home"."heading" is null or public.curation_valid_heading("team_home"."heading")),
	CONSTRAINT "team_home_positive_revision_check" CHECK ("team_home"."revision" > 0)
);

--> statement-breakpoint
CREATE TABLE "team_home_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"home_role" text NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"target_name" text NOT NULL,
	CONSTRAINT "team_home_item_position_key" UNIQUE("home_role","position"),
	CONSTRAINT "team_home_item_target_key" UNIQUE("home_role","kind","target_name"),
	CONSTRAINT "team_home_item_position_check" CHECK ("team_home_item"."position" >= 0),
	CONSTRAINT "team_home_item_kind_check" CHECK ("team_home_item"."kind" in ('area','metric','report')),
	CONSTRAINT "team_home_item_target_check" CHECK (length("team_home_item"."target_name") >= 1 and length("team_home_item"."target_name") <= 1024 and case "team_home_item"."kind"
    when 'area' then "team_home_item"."target_name" ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)*$'
    when 'metric' then length("team_home_item"."target_name") <= 200 and "team_home_item"."target_name" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'report' then "team_home_item"."target_name" like '%.html' and strpos("team_home_item"."target_name", '..') = 0 and "team_home_item"."target_name" !~ '[\\\x01-\x1f\x7f-\u009f]' and "team_home_item"."target_name" !~ '(^|/)[.]?(/|$)'
    else false end)
);

--> statement-breakpoint
ALTER TABLE "team_home_item" ADD CONSTRAINT "team_home_item_home_role_team_home_role_fk" FOREIGN KEY ("home_role") REFERENCES "public"."team_home"("role") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
create function public.curation_cap() returns trigger language plpgsql set search_path=pg_catalog,public as $$
begin
  if (select count(*) from public.team_home_item where home_role=new.home_role)>50 then
    raise exception 'At most 50 items' using errcode='23514',constraint='team_home_item_cap_check';
  end if;
  return null;
end $$;
revoke all on function public.curation_cap() from public;
create constraint trigger team_home_item_cap after insert or update on public.team_home_item
  deferrable initially deferred for each row execute function public.curation_cap();
set local role access_owner;
grant execute on function public.access_write_lock() to migrator;
reset role;
create trigger access_state_first before insert or update or delete on public.team_home for each statement execute function public.access_write_lock();
create trigger access_state_first before insert or update or delete on public.team_home_item for each statement execute function public.access_write_lock();
set local role access_owner;
revoke execute on function public.access_write_lock() from migrator;
reset role;
grant select on public.team_home,public.team_home_item to api_rw;
grant select,insert,update on public.team_home to access_owner;
grant select,insert,delete on public.team_home_item to access_owner;
--> statement-breakpoint
create function public.curation_snapshot(team text) returns jsonb
language sql stable set search_path=pg_catalog,public as $$
  select jsonb_build_object('role',team,'heading',h.heading,'revision',coalesce(h.revision,0)::text,
    'items',coalesce((select jsonb_agg(to_jsonb(i) - 'home_role' order by position)
      from public.team_home_item i where home_role=team),'[]'::jsonb)) from (values(1)) seed(n)
    left join public.team_home h on h.role=team
$$;
revoke all on function public.curation_snapshot(text) from public;
grant execute on function public.curation_snapshot(text) to api_rw,access_owner;
--> statement-breakpoint
create function public.curation_apply(person_id text,session_id text,channel text,client text,request uuid,change jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare prior jsonb; result jsonb; item jsonb; kept jsonb; ordinal integer=0;
  team text=change->>'role'; operation text=change->>'kind'; changed boolean=true;
begin
  perform public.lock_access_state();
  if channel not in ('web','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned)
    or exists(select from public.access_impersonation where target_session_id=session_id)
    or not (public.access_person(person_id)->'roles' ? 'admin') then
      raise exception 'Live original admin session required' using errcode='42501',constraint='curation_person_check'; end if;
  prior=public.curation_snapshot(team);
  if change->>'revision' is null then
    raise exception 'Explicit revision required' using errcode='23514',constraint='team_home_revision_check'; end if;
  if operation='clear' and prior->>'heading' is null and prior->'items'='[]'::jsonb then changed=false;
  else
    if prior->>'revision' is distinct from change->>'revision' then
      raise exception 'Revision changed' using errcode='23514',constraint='team_home_revision_check'; end if;
    if operation not in ('clear','replace') then raise invalid_parameter_value; end if;
    insert into public.team_home(role,heading,updated_by) values(team,change->>'heading',person_id)
      on conflict(role) do update set heading=excluded.heading,revision=team_home.revision+1,updated_by=person_id,updated_at=clock_timestamp();
    delete from public.team_home_item where home_role=team;
    if operation='replace' then
      for item in select value from jsonb_array_elements(change->'items') loop
        if item ? 'id' then
          select value into kept from jsonb_array_elements(prior->'items') where value->>'id'=item->>'id';
          if kept is null then raise no_data_found; end if;
          item=kept;
        end if;
        insert into public.team_home_item(id,home_role,position,kind,target_name)
          values(coalesce((item->>'id')::uuid,gen_random_uuid()),team,ordinal,item->>'kind',item->>'target_name');
        ordinal=ordinal+1;
      end loop;
    end if;
  end if;
  result=public.curation_snapshot(team);
  perform public.access_event(person_id,session_id,channel,client,request,'access_curation_' || operation,
    team,'allow','ok',prior,result);
  return jsonb_build_object('before',prior,'after',result,'changed',changed);
end $$;
revoke all on function public.curation_apply(text,text,text,text,uuid,jsonb) from public;
--> statement-breakpoint
create function public.curation_read(person_id text,session_id text,channel text,client text,request uuid,target text) returns void
language plpgsql security definer set search_path=pg_catalog,public as $$
declare context_id uuid;
begin
  if channel not in ('web','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned)
    then raise insufficient_privilege; end if;
  if exists(select from public.access_impersonation where target_session_id=session_id
    and (ended_at is not null or expires_at<=clock_timestamp())) then raise insufficient_privilege; end if;
  select id into context_id from public.access_impersonation where target_session_id=session_id
    and target_person_id=person_id and ended_at is null and expires_at>clock_timestamp();
  if found then
    perform public.impersonation_event(context_id,request,jsonb_build_object('action','access_curation_read',
      'resource_kind','access','resource_id',target,'decision','allow','status','ok'));
  else
    perform public.access_event(person_id,session_id,channel,client,request,'access_curation_read',target,'allow','ok',null,null);
  end if;
end $$;
revoke all on function public.curation_read(text,text,text,text,uuid,text) from public;
--> statement-breakpoint
create function public.curation_refusal(person_id text,session_id text,channel text,client text,request uuid,
  outcome text,principal_type text,principal_roles text[],target text) returns void
language plpgsql security definer set search_path=pg_catalog,public as $$
declare context_id uuid;
begin
  if session_id is not null then
    if not exists(select from public.session where id=session_id) then session_id=null;
    elsif principal_type <> 'person' or not exists(select from public.session where id=session_id and user_id=person_id)
      then raise insufficient_privilege; end if;
  end if;
  if principal_type='person' then
    principal_roles=array(select jsonb_array_elements_text(public.access_person(person_id)->'roles'));
  end if;
  select id into context_id from public.access_impersonation where target_session_id=session_id and target_person_id=person_id;
  if found then
    perform public.impersonation_event(context_id,request,jsonb_build_object('action','access_curation_refusal',
      'resource_kind','access','resource_id',target,'decision','deny','status',outcome));
  else
    insert into public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,action,
      resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id)
    values(principal_type,person_id,channel,client,session_id,request,'access_curation_refusal','access',target,
      'deny',outcome,principal_roles,case when principal_type='person' and session_id is not null then person_id end,session_id);
  end if;
end $$;
revoke all on function public.curation_refusal(text,text,text,text,uuid,text,text,text[],text) from public;
--> statement-breakpoint
grant create on schema public to access_owner;
alter function public.curation_apply(text,text,text,text,uuid,jsonb) owner to access_owner;
alter function public.curation_read(text,text,text,text,uuid,text) owner to access_owner;
alter function public.curation_refusal(text,text,text,text,uuid,text,text,text[],text) owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.curation_apply(text,text,text,text,uuid,jsonb),public.curation_read(text,text,text,text,uuid,text),
  public.curation_refusal(text,text,text,text,uuid,text,text,text[],text) to api_rw;
reset role;
