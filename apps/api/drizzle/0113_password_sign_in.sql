CREATE TABLE "password_credential" (
	"user_id" text PRIMARY KEY NOT NULL,
	"password_hash" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "password_credential_hash_check" CHECK ("password_credential"."password_hash" ~ '^[0-9a-f]{32}:[0-9a-f]{128}$')
);
--> statement-breakpoint
CREATE TABLE "password_link" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"token_digest" "bytea" NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "password_link_token_digest_check" CHECK (octet_length("password_link"."token_digest") = 32),
	CONSTRAINT "password_link_email_check" CHECK ("password_link"."email" = public.access_fold("password_link"."email") and char_length("password_link"."email") between 3 and 254 and "password_link"."email" ~ '^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+$'),
	CONSTRAINT "password_link_created_by_check" CHECK (char_length("password_link"."created_by") between 1 and 256),
	CONSTRAINT "password_link_expiry_check" CHECK (isfinite("password_link"."created_at") and "password_link"."expires_at" > "password_link"."created_at" and "password_link"."expires_at" <= "password_link"."created_at" + interval '24 hours'),
	CONSTRAINT "password_link_state_check" CHECK (("password_link"."used_at" is null or "password_link"."revoked_at" is null) and ("password_link"."used_at" is null or "password_link"."used_at" >= "password_link"."created_at") and ("password_link"."revoked_at" is null or "password_link"."revoked_at" >= "password_link"."created_at"))
);
--> statement-breakpoint
ALTER TABLE "password_credential" ADD CONSTRAINT "password_credential_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "password_link_token_digest_key" ON "password_link" USING btree ("token_digest");--> statement-breakpoint
CREATE UNIQUE INDEX "password_link_live_email_key" ON "password_link" USING btree ("email") WHERE "password_link"."used_at" is null and "password_link"."revoked_at" is null;--> statement-breakpoint
-- Password sign-in (docs/decisions/password_sign_in.md). The link token and
-- the password hash are credentials: api_rw holds no grant on either table and
-- reaches them only through the functions below, owned by access_owner. Every
-- write takes the access_state lock first, like the other identity tables.
set local role access_owner;--> statement-breakpoint
grant execute on function public.access_write_lock() to migrator;--> statement-breakpoint
reset role;--> statement-breakpoint
create trigger access_state_first before insert or update or delete on public.password_link for each statement execute function public.access_write_lock();--> statement-breakpoint
create trigger access_state_first before insert or update or delete on public.password_credential for each statement execute function public.access_write_lock();--> statement-breakpoint
set local role access_owner;--> statement-breakpoint
revoke execute on function public.access_write_lock() from migrator;--> statement-breakpoint
reset role;--> statement-breakpoint
revoke all on public.password_link, public.password_credential from public;--> statement-breakpoint
-- backup_reader reads every table the migrator makes (stack/postgres/init). These
-- hold credentials, like the tables migration 0036 closed: backups exclude their
-- rows, so pg_dump only needs to lock them.
revoke select on public.password_link, public.password_credential from backup_reader;--> statement-breakpoint
grant maintain on public.password_link, public.password_credential to backup_reader;--> statement-breakpoint
grant select, insert, update on public.password_link to access_owner;--> statement-breakpoint
grant select, insert, update on public.password_credential to access_owner;--> statement-breakpoint
-- A new link lets its person back in: the issue functions clear the address's
-- sign-in counts (auth/password.ts), keyed by its SHA-256 digest.
grant select (key), delete on public.rate_limit to access_owner;--> statement-breakpoint
-- An admin's link for an address: only one that may sign in with a password,
-- through a live email assignment or pending invitation for provider password,
-- and not one another provider's person holds. A newer link revokes the older.
create function public.password_link_issue(person_id text, session_id text, channel text, client text,
  request uuid, address text, digest bytea) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare folded text=public.access_fold(address); issued timestamptz; revoked integer; link public.password_link;
  actor_roles text[]; held text;
begin
  perform public.lock_access_state();
  if channel not in ('web','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
      where s.id=session_id and u.id=person_id and s.expires_at > clock_timestamp() and not u.banned)
    or exists(select from public.access_impersonation where target_session_id=session_id)
  then raise exception 'Live original person session required' using errcode='42501'; end if;
  actor_roles=array(select jsonb_array_elements_text(public.access_person(person_id)->'roles'));
  select provider into held from public."user" where public.access_fold(email)=folded;
  if held is not null and held <> 'password' then
    raise exception 'Address signs in with another provider' using errcode='23514', constraint='password_link_other_provider';
  end if;
  if not exists(select from public.access_assignment a where a.email is not null and a.provider='password'
      and public.access_fold(a.email)=folded
      and (a.state='active' or (a.state='pending' and a.expires_at > clock_timestamp()))) then
    raise exception 'No password assignment names this address' using errcode='23514', constraint='password_link_no_assignment';
  end if;
  issued=clock_timestamp();
  update public.password_link set revoked_at=issued where email=folded and used_at is null and revoked_at is null;
  get diagnostics revoked = row_count;
  insert into public.password_link(email,token_digest,created_by,created_at,expires_at)
    values(folded,digest,person_id,issued,issued+interval '24 hours') returning * into link;
  delete from public.rate_limit where key = 'password-address|' || encode(sha256(convert_to(folded,'UTF8')),'hex')
    or key like 'password-email|' || encode(sha256(convert_to(folded,'UTF8')),'hex') || '|%';
  perform public.access_event(person_id,session_id,channel,client,request,'password_link_issue',folded,'allow','ok',null,
    jsonb_build_object('link_id',link.id,'email',folded,'expires_at',link.expires_at,'revoked_links',revoked),actor_roles);
  return jsonb_build_object('id',link.id,'email',folded,'expires_at',link.expires_at,'revoked_links',revoked);
end $$;--> statement-breakpoint
revoke all on function public.password_link_issue(text,text,text,text,uuid,text,bytea) from public;--> statement-breakpoint
-- The operator's local bootstrap or recovery link, through the migrator
-- connection only: the same rules, with the operator named in the audit.
create function public.password_link_issue_local(address text, operator_id text, digest bytea) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare folded text=public.access_fold(address); issued timestamptz; revoked integer; link public.password_link; held text;
begin
  perform public.lock_access_state();
  if operator_id is null or operator_id='' then
    raise exception 'Operator is required' using errcode='23514', constraint='access_local_operator_check';
  end if;
  select provider into held from public."user" where public.access_fold(email)=folded;
  if held is not null and held <> 'password' then
    raise exception 'Address signs in with another provider' using errcode='23514', constraint='password_link_other_provider';
  end if;
  if not exists(select from public.access_assignment a where a.email is not null and a.provider='password'
      and public.access_fold(a.email)=folded
      and (a.state='active' or (a.state='pending' and a.expires_at > clock_timestamp()))) then
    raise exception 'No password assignment names this address' using errcode='23514', constraint='password_link_no_assignment';
  end if;
  issued=clock_timestamp();
  update public.password_link set revoked_at=issued where email=folded and used_at is null and revoked_at is null;
  get diagnostics revoked = row_count;
  insert into public.password_link(email,token_digest,created_by,created_at,expires_at)
    values(folded,digest,operator_id,issued,issued+interval '24 hours') returning * into link;
  delete from public.rate_limit where key = 'password-address|' || encode(sha256(convert_to(folded,'UTF8')),'hex')
    or key like 'password-email|' || encode(sha256(convert_to(folded,'UTF8')),'hex') || '|%';
  insert into public.audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,"after")
    values('person',operator_id,'cli',gen_random_uuid(),'password_link_issue','access',folded,'allow','ok',
      jsonb_build_object('link_id',link.id,'email',folded,'expires_at',link.expires_at,'revoked_links',revoked,'local',true));
  return jsonb_build_object('id',link.id,'email',folded,'expires_at',link.expires_at,'revoked_links',revoked);
end $$;--> statement-breakpoint
revoke all on function public.password_link_issue_local(text,text,bytea) from public;--> statement-breakpoint
-- The address a live link names, or null: the set-password page shows it.
create function public.password_link_email(digest bytea) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select email from public.password_link where token_digest=digest and used_at is null
    and revoked_at is null and expires_at > clock_timestamp()
$$;--> statement-breakpoint
revoke all on function public.password_link_email(bytea) from public;--> statement-breakpoint
-- Spends a live link on the password person its address names: the link is
-- used once, the hash replaces any earlier one, and the event names the link,
-- never the token or the hash. The caller ends the person's sessions and
-- connections in the same transaction.
create function public.password_link_redeem(digest bytea, person_id text, hash text, request uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare link public.password_link; person public."user"; replaced boolean;
begin
  perform public.lock_access_state();
  select * into link from public.password_link where token_digest=digest and used_at is null
    and revoked_at is null and expires_at > clock_timestamp() for update;
  if not found then
    raise exception 'The link is expired, used or replaced' using errcode='23514', constraint='password_link_unusable';
  end if;
  select * into person from public."user" where id=person_id;
  if not found or person.provider <> 'password' or public.access_fold(person.email) <> link.email then
    raise exception 'The link names another person' using errcode='23514', constraint='password_link_person_check';
  end if;
  -- Access removed after the link was issued ends the link's use too.
  if not exists(select from public.access_assignment a where a.email is not null and a.provider='password'
      and public.access_fold(a.email)=link.email
      and (a.state='active' or (a.state='pending' and a.expires_at > clock_timestamp()))) then
    raise exception 'No password assignment names this address' using errcode='23514', constraint='password_link_no_assignment';
  end if;
  update public.password_link set used_at=clock_timestamp() where id=link.id;
  replaced=exists(select from public.password_credential where user_id=person_id);
  insert into public.password_credential(user_id,password_hash) values(person_id,hash)
    on conflict(user_id) do update set password_hash=excluded.password_hash, set_at=clock_timestamp();
  perform public.access_event(person_id,null,'web',null,request,'password_set',link.email,'allow','ok',null,
    jsonb_build_object('link_id',link.id,'email',link.email,'replaced',replaced),null);
  return jsonb_build_object('link_id',link.id,'email',link.email,'replaced',replaced);
end $$;--> statement-breakpoint
revoke all on function public.password_link_redeem(bytea,text,text,uuid) from public;--> statement-breakpoint
-- The stored hash of a password person, or null, for the sign-in to verify.
create function public.password_hash_of(person_id text) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select c.password_hash from public.password_credential c join public."user" u on u.id=c.user_id
    where c.user_id=person_id and u.provider='password'
$$;--> statement-breakpoint
revoke all on function public.password_hash_of(text) from public;--> statement-breakpoint
grant create on schema public to access_owner;--> statement-breakpoint
alter function public.password_link_issue(text,text,text,text,uuid,text,bytea) owner to access_owner;--> statement-breakpoint
alter function public.password_link_issue_local(text,text,bytea) owner to access_owner;--> statement-breakpoint
alter function public.password_link_email(bytea) owner to access_owner;--> statement-breakpoint
alter function public.password_link_redeem(bytea,text,text,uuid) owner to access_owner;--> statement-breakpoint
alter function public.password_hash_of(text) owner to access_owner;--> statement-breakpoint
revoke create on schema public from access_owner;--> statement-breakpoint
set local role access_owner;--> statement-breakpoint
grant execute on function public.password_link_issue(text,text,text,text,uuid,text,bytea), public.password_link_email(bytea),
  public.password_link_redeem(bytea,text,text,uuid), public.password_hash_of(text) to api_rw;--> statement-breakpoint
grant execute on function public.password_link_issue_local(text,text,bytea) to migrator;--> statement-breakpoint
reset role;
