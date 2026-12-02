-- Immutable shape helpers keep element validation in the database.
create function public.access_fold(value text) returns text
language sql immutable strict set search_path = pg_catalog, public
as $$ select translate(value,
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') $$;
--> statement-breakpoint
-- PostgreSQL's locale whitespace differs from the project format's JavaScript regex.
create function public.access_has_space(value text) returns boolean
language sql immutable strict set search_path = pg_catalog, public
as $$ select value ~
  U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]' $$;
--> statement-breakpoint
create function public.access_valid_roles(value text[]) returns boolean
language sql immutable strict set search_path = pg_catalog, public
as $$ select coalesce(array_ndims(value) = 1 and cardinality(value) > 0
  and not exists (select from unnest(value) role
    where role is null or role !~ '^[a-z][a-z0-9_]*$'), false) $$;
--> statement-breakpoint
create function public.access_valid_attributes(value jsonb) returns boolean
language plpgsql immutable strict set search_path = pg_catalog, public as $$
declare item jsonb;
begin
  if jsonb_typeof(value) <> 'object' then return false; end if;
  for item in select v from jsonb_each(value) entry(k,v) loop
    if jsonb_typeof(item) <> 'array' then return false; end if;
    if exists(select from jsonb_array_elements(item) element
      where jsonb_typeof(element) <> 'string') then return false; end if;
  end loop;
  return true;
end $$;
--> statement-breakpoint
create function public.access_valid_matcher(
  email text, domain text, idp_group text) returns boolean
language sql immutable set search_path = pg_catalog, public as $$
  select num_nonnulls(email, domain, idp_group) = 1
    and (email is null or (email ~ '^[^@]+@[^@]+\.[^@]+$'
      and not public.access_has_space(email)))
    and (domain is null or (domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'
      and domain not in ('gmail.com','googlemail.com','outlook.com','hotmail.com',
        'live.com','msn.com','yahoo.com','icloud.com','me.com','aol.com','proton.me',
        'protonmail.com','gmx.com','gmx.de','web.de','mail.com','yandex.com',
        'qq.com','163.com')))
    and (idp_group is null or (idp_group <> ''
      and not public.access_has_space(left(idp_group,1))
      and not public.access_has_space(right(idp_group,1))
      and idp_group !~ U&'[\000A\000D\2028\2029]'))
$$;
--> statement-breakpoint
CREATE TABLE "access_assignment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text,
	"domain" text,
	"idp_group" text,
	"provider" text NOT NULL,
	"roles" text[] NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"claim_kind" text DEFAULT 'ordinary' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"accepted_user_id" text,
	"accepted_assignment_id" uuid,
	"revoked_at" timestamp with time zone,
	"template" text,
	CONSTRAINT "access_assignment_roles_check" CHECK (public.access_valid_roles("access_assignment"."roles")),
	CONSTRAINT "access_assignment_attributes_check" CHECK (public.access_valid_attributes("access_assignment"."attributes")),
	CONSTRAINT "access_assignment_matcher_check" CHECK (public.access_valid_matcher("access_assignment"."email", "access_assignment"."domain", "access_assignment"."idp_group") and "access_assignment"."provider" <> '' and not public.access_has_space("access_assignment"."provider")),
	CONSTRAINT "access_assignment_state_check" CHECK ("access_assignment"."state" in ('pending','active','revoked') and ("access_assignment"."state" <> 'pending' or ("access_assignment"."email" is not null and "access_assignment"."expires_at" is not null and "access_assignment"."accepted_at" is null and "access_assignment"."accepted_user_id" is null)) and ("access_assignment"."expires_at" is null or (isfinite("access_assignment"."expires_at") and "access_assignment"."expires_at" > "access_assignment"."created_at" and "access_assignment"."expires_at" <= "access_assignment"."created_at" + interval '7 days')) and ("access_assignment"."state" = 'revoked') = ("access_assignment"."revoked_at" is not null)),
	CONSTRAINT "access_assignment_claim_check" CHECK ("access_assignment"."claim_kind" in ('ordinary','local','recovery') and ("access_assignment"."claim_kind" = 'ordinary' or "access_assignment"."email" is not null) and ("access_assignment"."claim_kind" <> 'recovery' or "access_assignment"."state" in ('pending','revoked')) and ("access_assignment"."accepted_assignment_id" is null or ("access_assignment"."accepted_at" is not null and "access_assignment"."accepted_user_id" is not null)) and "access_assignment"."revision" >= 1 and "access_assignment"."created_by" <> '' and isfinite("access_assignment"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "access_impersonation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_person_id" text NOT NULL,
	"target_person_id" text NOT NULL,
	"actor_session_id" text NOT NULL,
	"target_session_id" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	CONSTRAINT "access_impersonation_target_session_id_unique" UNIQUE("target_session_id"),
	CONSTRAINT "access_impersonation_context_check" CHECK ("access_impersonation"."actor_person_id" <> "access_impersonation"."target_person_id" and "access_impersonation"."actor_session_id" <> "access_impersonation"."target_session_id" and isfinite("access_impersonation"."started_at") and isfinite("access_impersonation"."expires_at") and "access_impersonation"."expires_at" > "access_impersonation"."started_at" and "access_impersonation"."expires_at" <= "access_impersonation"."started_at" + interval '900 seconds' and (("access_impersonation"."ended_at" is null and "access_impersonation"."end_reason" is null) or ("access_impersonation"."ended_at" is not null and "access_impersonation"."end_reason" is not null and "access_impersonation"."ended_at" >= "access_impersonation"."started_at" and "access_impersonation"."end_reason" in ('return','sign_out','timeout','access_revocation'))))
);
--> statement-breakpoint
CREATE TABLE "access_state" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"initialized" boolean DEFAULT false NOT NULL,
	CONSTRAINT "access_state_singleton_check" CHECK ("access_state"."id" and "access_state"."revision" >= 0)
);
--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "actor_person_id" text;--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "actor_session_id" text;--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "impersonation_id" uuid;--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "before" jsonb;--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "after" jsonb;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "banned" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "ban_reason" text;--> statement-breakpoint
ALTER TABLE "access_assignment" ADD CONSTRAINT "access_assignment_accepted_user_id_user_id_fk" FOREIGN KEY ("accepted_user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_assignment" ADD CONSTRAINT "access_assignment_accepted_assignment_id_fk" FOREIGN KEY ("accepted_assignment_id") REFERENCES "public"."access_assignment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_impersonation" ADD CONSTRAINT "access_impersonation_actor_person_id_user_id_fk" FOREIGN KEY ("actor_person_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_impersonation" ADD CONSTRAINT "access_impersonation_target_person_id_user_id_fk" FOREIGN KEY ("target_person_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_impersonation" ADD CONSTRAINT "access_impersonation_actor_session_id_session_id_fk" FOREIGN KEY ("actor_session_id") REFERENCES "public"."session"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_impersonation" ADD CONSTRAINT "access_impersonation_target_session_id_session_id_fk" FOREIGN KEY ("target_session_id") REFERENCES "public"."session"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "access_assignment_live_matcher_key" ON "access_assignment" USING btree ("provider",coalesce(public.access_fold("email"), "domain", "idp_group"),(case when "email" is not null then 'email' when "domain" is not null then 'domain' else 'group' end)) WHERE "access_assignment"."state" <> 'revoked' and "access_assignment"."claim_kind" <> 'recovery';--> statement-breakpoint
CREATE UNIQUE INDEX "access_assignment_pending_recovery_key" ON "access_assignment" USING btree ("provider",public.access_fold("email")) WHERE "access_assignment"."state" = 'pending' and "access_assignment"."claim_kind" = 'recovery';
--> statement-breakpoint
insert into public.access_state default values;
--> statement-breakpoint
revoke insert, update on public."user" from api_rw;
grant insert(id,name,email,email_verified,image,created_at,updated_at,email_verified_at_sign_in,domain_verified,groups,provider,theme),
  update(name,email,email_verified,image,updated_at,email_verified_at_sign_in,domain_verified,groups,provider,theme)
  on public."user" to api_rw;
grant select on public.access_assignment, public.access_state, public.access_impersonation to api_rw;
-- A function owner can neither create another function nor become a runtime login.
grant usage on schema public to access_owner;
grant select on public."user", public.session, public.access_assignment, public.access_state, public.access_impersonation to access_owner;
grant insert, update on public.access_assignment, public.access_state, public.access_impersonation to access_owner;
grant update(banned,ban_reason) on public."user" to access_owner;
grant delete on public.session, public.oauth_access_token, public.oauth_refresh_token, public.device_code, public.verification to access_owner;
grant insert on public.audit_event to access_owner;
grant usage on sequence public.audit_event_id_seq to access_owner;
grant create on schema public to access_owner;
--> statement-breakpoint
create function public.lock_access_state() returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  -- Updating the common row also invalidates a stale REPEATABLE READ snapshot.
  update public.access_state set revision=revision+1 where id;
  if not found then raise exception 'Access state is missing' using errcode='23514', constraint='access_state_singleton_check'; end if;
end $$;
revoke all on function public.lock_access_state() from public;
grant execute on function public.lock_access_state() to api_rw, migrator;
--> statement-breakpoint
create function public.access_write_lock() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  perform public.lock_access_state();
  return null;
end $$;
revoke all on function public.access_write_lock() from public;
-- Reserve access state before tuple locks only when a write can change admission.
-- New identities, profile updates and credential bookkeeping cannot remove an anchor.
create trigger access_state_first before delete on public."user" for each statement execute function public.access_write_lock();
create trigger access_identity_state_first before update of email,provider,email_verified_at_sign_in,domain_verified,groups,banned,ban_reason
  on public."user" for each statement execute function public.access_write_lock();
create trigger access_state_first before insert or update or delete on public.access_assignment for each statement execute function public.access_write_lock();
create trigger access_state_first before insert or update or delete on public.access_impersonation for each statement execute function public.access_write_lock();
--> statement-breakpoint
create function public.access_has_anchor() returns boolean
language sql stable set search_path = pg_catalog, public as $$
  select exists(select from public.access_assignment a join public."user" u
    on a.accepted_user_id=u.id and public.access_fold(a.email)=public.access_fold(u.email) and a.provider=u.provider
    where a.state='active' and 'admin'=any(a.roles) and u.email_verified_at_sign_in and not u.banned)
$$;
revoke all on function public.access_has_anchor() from public;
grant execute on function public.access_has_anchor() to access_owner, migrator;
--> statement-breakpoint
create function public.access_guard_admin() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if (select initialized from public.access_state where id) and not public.access_has_anchor() then
    raise exception 'The last direct admin must remain' using errcode='23514', constraint='access_last_admin_check';
  end if;
  return null;
end $$;
revoke all on function public.access_guard_admin() from public;
create constraint trigger access_last_admin_check after delete on public."user"
  deferrable initially deferred for each row execute function public.access_guard_admin();
create constraint trigger access_updated_admin_check after update on public."user"
  deferrable initially deferred for each row
  when (old.email is distinct from new.email or old.provider is distinct from new.provider
    or old.email_verified_at_sign_in is distinct from new.email_verified_at_sign_in
    or old.domain_verified is distinct from new.domain_verified or old.groups is distinct from new.groups
    or old.banned is distinct from new.banned or old.ban_reason is distinct from new.ban_reason)
  execute function public.access_guard_admin();
create constraint trigger access_last_admin_check after insert or update or delete on public.access_assignment
  deferrable initially deferred for each row execute function public.access_guard_admin();
create constraint trigger access_last_admin_check after insert or update or delete on public.access_state
  deferrable initially deferred for each row execute function public.access_guard_admin();
--> statement-breakpoint
create function public.access_keep_initialized() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  if tg_op='DELETE' or (old.initialized and not new.initialized) then
    raise exception 'Initialized state cannot be cleared' using errcode='23514', constraint='access_last_admin_check';
  end if;
  return new;
end $$;
revoke all on function public.access_keep_initialized() from public;
create trigger access_keep_initialized before update or delete on public.access_state
  for each row execute function public.access_keep_initialized();
--> statement-breakpoint
create function public.access_assignment_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if new.email is not null and new.state='active' and not exists(
    select from public."user" u where u.id=new.accepted_user_id and u.email_verified_at_sign_in
      and public.access_fold(u.email)=public.access_fold(new.email) and u.provider=new.provider
  ) then
    raise exception 'An active address needs its verified person' using errcode='23514', constraint='access_assignment_person_check';
  end if;
  update public.access_state set revision=revision+1,
    initialized=initialized or public.access_has_anchor() where id;
  return null;
end $$;
revoke all on function public.access_assignment_guard() from public;
create constraint trigger access_assignment_person_check after insert or update on public.access_assignment
  deferrable initially immediate for each row execute function public.access_assignment_guard();
--> statement-breakpoint
-- SECURITY INVOKER is essential: a definer trigger would disguise the writer.
create function public.access_audit_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
  if current_user <> 'access_owner' and (
    starts_with(new.action,'access_') or starts_with(new.action,'impersonation_')
    or new.actor_person_id is not null or new.actor_session_id is not null or new.impersonation_id is not null
  ) then raise exception 'Reserved access evidence' using errcode='42501'; end if;
  return new;
end $$;
revoke all on function public.access_audit_guard() from public;
create trigger access_reserved_audit before insert on public.audit_event
  for each row execute function public.access_audit_guard();
--> statement-breakpoint
-- The invoker check also covers OLD, so a local claim cannot be laundered.
create function public.access_local_claim_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
  if current_user <> 'access_owner' and (
    new.claim_kind in ('local','recovery') or new.accepted_assignment_id is not null
    or (tg_op='UPDATE' and (old.claim_kind in ('local','recovery') or old.accepted_assignment_id is not null))
  ) then raise exception 'Local claims require their guarded functions' using errcode='42501'; end if;
  return new;
end $$;
revoke all on function public.access_local_claim_guard() from public;
create trigger access_local_claim_guard before insert or update on public.access_assignment
  for each row execute function public.access_local_claim_guard();
--> statement-breakpoint
create function public.access_local_claim(address text, provider_id text, operator_id text, reason text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public as $$
declare claim_id uuid; initialized boolean;
begin
  perform public.lock_access_state();
  select s.initialized into initialized from public.access_state s where id;
  if operator_id is null or operator_id='' or reason is null or reason='' then
    raise exception 'Operator and reason are required' using errcode='23514', constraint='access_local_operator_check';
  end if;
  if initialized and not public.access_has_anchor() then
    raise exception 'Restore valid initialized state' using errcode='23514', constraint='access_last_admin_check';
  end if;
  if not initialized and exists(select from public.access_assignment where claim_kind='local' and state <> 'revoked' and expires_at > clock_timestamp()) then
    raise exception 'Bootstrap is already pending' using errcode='23514', constraint='access_bootstrap_pending_check';
  end if;
  update public.access_assignment set state='revoked', revoked_at=clock_timestamp()
    where claim_kind in ('local','recovery') and state='pending' and expires_at <= clock_timestamp()
      and (not initialized or (public.access_fold(email)=public.access_fold(address) and provider=provider_id));
  insert into public.access_assignment(email,provider,roles,state,claim_kind,created_by,expires_at)
    values(address,provider_id,array['admin'],'pending',case when initialized then 'recovery' else 'local' end,operator_id,now()+interval '7 days') returning id into claim_id;
  insert into public.audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,reason,"after")
    values('person',operator_id,'cli',gen_random_uuid(),case when initialized then 'access_recovery' else 'access_bootstrap' end,
      'access_assignment',claim_id::text,'allow',reason,jsonb_build_object('provider',provider_id,'state','pending'));
  return claim_id;
end $$;
revoke all on function public.access_local_claim(text,text,text,text) from public;
grant execute on function public.access_local_claim(text,text,text,text) to migrator;
--> statement-breakpoint
create function public.access_accept_local_claim(claim_id uuid, person_id text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public as $$
declare claim public.access_assignment; live public.access_assignment;
  person_banned boolean; prior jsonb;
begin
  perform public.lock_access_state();
  select * into claim from public.access_assignment where id=claim_id for update;
  if not found then return null; end if;
  select banned into person_banned from public."user" where id=person_id
    and email_verified_at_sign_in and provider=claim.provider
    and public.access_fold(email)=public.access_fold(claim.email);
  if not found then return null; end if;
  -- A consumed claim remains tied to its original canonical row forever.
  if claim.accepted_assignment_id is not null then
    return (select id from public.access_assignment where id=claim.accepted_assignment_id
      and state='active' and accepted_user_id=person_id and not person_banned);
  end if;
  if claim.claim_kind not in ('local','recovery') or claim.state <> 'pending'
    or claim.expires_at <= clock_timestamp()
    or (person_banned and claim.claim_kind <> 'recovery') then return null; end if;
  select * into live from public.access_assignment where id <> claim.id and state <> 'revoked'
    and claim_kind <> 'recovery' and provider=claim.provider
    and public.access_fold(email)=public.access_fold(claim.email) for update;
  prior=jsonb_build_object('assignment',to_jsonb(live),'banned',person_banned);
  if live.id is not null and live.state='pending' and live.expires_at <= clock_timestamp() then
    -- Expired ordinary invitations contribute no privileges to recovery.
    update public.access_assignment set state='revoked',revoked_at=clock_timestamp(),revision=revision+1 where id=live.id;
    live.id=null;
  end if;
  if live.id is null then
    update public.access_assignment set state='active',claim_kind='ordinary',
      accepted_user_id=person_id,accepted_at=clock_timestamp(),accepted_assignment_id=id,revision=revision+1
      where id=claim.id returning * into live;
  else
    update public.access_assignment set roles=array(select distinct role from unnest(live.roles || claim.roles) role order by role),
      state='active',accepted_user_id=person_id,accepted_at=coalesce(accepted_at,clock_timestamp()),revision=revision+1
      where id=live.id returning * into live;
    update public.access_assignment set state='revoked',revoked_at=clock_timestamp(),
      accepted_user_id=person_id,accepted_at=clock_timestamp(),accepted_assignment_id=live.id,revision=revision+1 where id=claim.id;
  end if;
  if person_banned then
    update public."user" set banned=false,ban_reason=null where id=person_id;
  end if;
  insert into public.audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,"before","after")
    values('person',person_id,'browser',gen_random_uuid(),'access_accept','access_assignment',live.id::text,'allow',prior,
      jsonb_build_object('assignment',to_jsonb(live),'banned',false,'claim_id',claim.id));
  return live.id;
end $$;
revoke all on function public.access_accept_local_claim(uuid,text) from public;
grant execute on function public.access_accept_local_claim(uuid,text) to migrator;
--> statement-breakpoint
create function public.access_matches(a public.access_assignment, address text, provider_id text, email_verified boolean, domain_verified boolean, groups text[]) returns boolean
language sql immutable set search_path = pg_catalog, public as $$
  select a.provider=provider_id and (
    (a.email is not null and email_verified and public.access_fold(a.email)=public.access_fold(address))
    or (a.domain is not null and domain_verified and a.domain=split_part(public.access_fold(address),'@',2))
    or (a.idp_group is not null and a.idp_group=any(groups)))
$$;
revoke all on function public.access_matches(public.access_assignment,text,text,boolean,boolean,text[]) from public;
grant execute on function public.access_matches(public.access_assignment,text,text,boolean,boolean,text[]) to api_rw, access_owner, migrator;
revoke all on function public.access_fold(text), public.access_has_space(text), public.access_valid_roles(text[]), public.access_valid_attributes(jsonb), public.access_valid_matcher(text,text,text) from public;
grant execute on function public.access_fold(text), public.access_has_space(text), public.access_valid_roles(text[]), public.access_valid_attributes(jsonb), public.access_valid_matcher(text,text,text) to api_rw, access_owner, migrator;
alter function public.lock_access_state() owner to access_owner;
alter function public.access_write_lock() owner to access_owner;
alter function public.access_guard_admin() owner to access_owner;
alter function public.access_assignment_guard() owner to access_owner;
alter function public.access_local_claim(text,text,text,text) owner to access_owner;
alter function public.access_accept_local_claim(uuid,text) owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.lock_access_state(), public.access_local_claim(text,text,text,text), public.access_accept_local_claim(uuid,text) to migrator;
reset role;
