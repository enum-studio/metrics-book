CREATE TABLE "metric_follower" (
	"user_id" text NOT NULL,
	"metric_key" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metric_follower_user_id_metric_key_pk" PRIMARY KEY("user_id","metric_key"),
	CONSTRAINT "metric_follower_key_check" CHECK (length("metric_follower"."metric_key") <= 200 and "metric_follower"."metric_key" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$')
);
--> statement-breakpoint
CREATE TABLE "metric_owner" (
	"metric_key" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"assigned_by" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "metric_owner_key_check" CHECK (length("metric_owner"."metric_key") <= 200 and "metric_owner"."metric_key" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'),
	CONSTRAINT "metric_owner_email_check" CHECK ("metric_owner"."email" = public.access_fold("metric_owner"."email") and public.access_valid_matcher("metric_owner"."email",null,null)),
	CONSTRAINT "metric_owner_revision_check" CHECK ("metric_owner"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "person_title" (
	"email" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"set_by" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "person_title_email_check" CHECK ("person_title"."email" = public.access_fold("person_title"."email") and public.access_valid_matcher("person_title"."email",null,null)),
	CONSTRAINT "person_title_title_check" CHECK (public.curation_valid_heading("person_title"."title")),
	CONSTRAINT "person_title_revision_check" CHECK ("person_title"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "metric_follower" ADD CONSTRAINT "metric_follower_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Only narrow definers may mutate these settings or attest their access events.
grant select on public.metric_owner,public.metric_follower,public.person_title to api_rw;
grant select,insert,update,delete on public.metric_owner to access_owner;
grant select,insert,delete on public.metric_follower to access_owner;
grant select,insert,update,delete on public.person_title to access_owner;
--> statement-breakpoint
create function public.metric_people_apply(person_id text,session_id text,channel text,client text,request uuid,change jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare prior jsonb; result jsonb; target text; operation text=change->>'kind'; affected integer;
begin
  if operation='follow' then
    -- A person serializes only their own settings, including an absent follow row.
    perform pg_advisory_xact_lock(hashtextextended('metric_follow:' || person_id,0));
  else perform public.lock_access_state(); end if;
  if channel not in ('web','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned)
    or exists(select from public.access_impersonation where target_session_id=session_id) then
    raise insufficient_privilege using constraint='curation_person_check'; end if;
  if operation='title' then
    if not (public.access_person(person_id)->'roles' ? 'admin') then raise insufficient_privilege; end if;
    target=public.access_fold(change->>'email');
    select to_jsonb(t) into prior from public.person_title t where email=target;
    insert into public.person_title(email,title,set_by) values(target,change->>'title',person_id)
      on conflict(email) do update set title=excluded.title,set_by=person_id,at=clock_timestamp(),revision=person_title.revision+1;
    select to_jsonb(t) into result from public.person_title t where email=target;
    affected=1;
  elsif operation='owner' then
    target=change->>'metric';
    select to_jsonb(o) into prior from public.metric_owner o where metric_key=target;
    if change->>'email' is null then
      delete from public.metric_owner where metric_key=target;
    else
      insert into public.metric_owner(metric_key,email,assigned_by) values(target,public.access_fold(change->>'email'),person_id)
        on conflict(metric_key) do update set email=excluded.email,assigned_by=person_id,at=clock_timestamp(),revision=metric_owner.revision+1;
    end if;
    get diagnostics affected=row_count;
    select to_jsonb(o) into result from public.metric_owner o where metric_key=target;
  elsif operation='follow' then
    target=change->>'metric';
    select to_jsonb(f) into prior from public.metric_follower f where metric_key=target and user_id=person_id;
    if (change->>'following')::boolean then
      insert into public.metric_follower(user_id,metric_key) values(person_id,target) on conflict do nothing;
    else
      delete from public.metric_follower where user_id=person_id and metric_key=target;
    end if;
    get diagnostics affected=row_count;
    select to_jsonb(f) into result from public.metric_follower f where metric_key=target and user_id=person_id;
  else raise invalid_parameter_value;
  end if;
  perform public.access_event(person_id,session_id,channel,client,request,'access_metric_' || operation,
    target,'allow','ok',prior,result);
  return jsonb_build_object('applied',true,'actor',person_id,'affected_count',affected,
    'changes',case when affected=0 then '[]'::jsonb else jsonb_build_array(jsonb_build_object('kind',operation,'id',target)) end,
    'diff',jsonb_build_object('before',prior,'after',result));
end $$;
revoke all on function public.metric_people_apply(text,text,text,text,uuid,jsonb) from public;
grant create on schema public to access_owner;
alter function public.metric_people_apply(text,text,text,text,uuid,jsonb) owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.metric_people_apply(text,text,text,text,uuid,jsonb) to api_rw;
reset role;

--> statement-breakpoint
create function public.metric_people_read(person_id text,session_id text,channel text,client text,request uuid,target text,follows boolean) returns void
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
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
    perform public.impersonation_event(context_id,request,jsonb_build_object('action',case when follows then 'access_metric_follows_read' else 'access_metric_read' end,
      'resource_kind','access','resource_id',target,'decision','allow','status','ok'));
  else
    perform public.access_event(person_id,session_id,channel,client,request,case when follows then 'access_metric_follows_read' else 'access_metric_read' end,target,'allow','ok',null,null);
  end if;
end $$;
revoke all on function public.metric_people_read(text,text,text,text,uuid,text,boolean) from public;

--> statement-breakpoint
create function public.metric_people_refusal(person_id text,session_id text,channel text,client text,request uuid,
  outcome text,principal_type text,principal_roles text[],target text) returns void
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare context_id uuid; proved boolean=false;
begin
  if target not in ('metric_owner','metric_follow','metric_read','metric_follows','person_title') then raise invalid_parameter_value; end if;
  if session_id is not null and exists(select from public.session where id=session_id) then
    if principal_type <> 'person' or not exists(select from public.session where id=session_id and user_id=person_id)
      then raise insufficient_privilege; end if;
    proved=exists(select from public.session s join public."user" u on u.id=s.user_id
      where s.id=session_id and s.expires_at>clock_timestamp() and not u.banned);
  end if;
  select id into context_id from public.access_impersonation
    where proved and principal_type='person' and target_session_id=session_id and target_person_id=person_id
      and ended_at is null and expires_at > clock_timestamp()
      and exists(select from public.session a join public."user" u on u.id=a.user_id
        where a.id=actor_session_id and u.id=actor_person_id and a.expires_at>clock_timestamp() and not u.banned);
  proved=proved and not exists(select from public.access_impersonation
    where target_session_id=session_id and context_id is null);
  if proved then
    principal_roles=array(select jsonb_array_elements_text(public.access_person(person_id)->'roles'));
  else
    principal_roles='{}'; session_id=null;
  end if;
  if proved and context_id is not null then
    perform public.impersonation_event(context_id,request,jsonb_build_object('action','access_' || target || '_refusal',
      'resource_kind','access','resource_id',target,'decision','deny','status',outcome));
  else
    insert into public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,action,
      resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id,reason)
    values(principal_type,person_id,channel,client,session_id,request,'access_' || target || '_refusal','access',target,
      'deny',outcome,principal_roles,case when proved then person_id end,session_id,
      case when not proved then 'unverified_principal' end);
  end if;
end $$;
revoke all on function public.metric_people_refusal(text,text,text,text,uuid,text,text,text[],text) from public;
--> statement-breakpoint
create function public.metric_person_erased() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
begin
  delete from public.metric_owner where email=public.access_fold(old.email);
  delete from public.person_title where email=public.access_fold(old.email);
  return old;
end $$;
revoke all on function public.metric_person_erased() from public;
create trigger metric_person_erased after delete on public."user" for each row execute function public.metric_person_erased();
--> statement-breakpoint
grant create on schema public to access_owner;
alter function public.metric_people_read(text,text,text,text,uuid,text,boolean) owner to access_owner;
alter function public.metric_people_refusal(text,text,text,text,uuid,text,text,text[],text) owner to access_owner;
alter function public.metric_person_erased() owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.metric_people_read(text,text,text,text,uuid,text,boolean),
  public.metric_people_refusal(text,text,text,text,uuid,text,text,text[],text) to api_rw;
reset role;
