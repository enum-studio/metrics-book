-- Reverses 0156. A link whose grant ended is revoked first, since the older
-- functions do not look. Then the older functions come back.
grant create on schema public to access_owner;
--> statement-breakpoint
set local role access_owner;
--> statement-breakpoint
update public.password_link l set revoked_at=clock_timestamp()
  where l.used_at is null and l.revoked_at is null and not public.password_link_live(l);
--> statement-breakpoint
create or replace function public.password_link_issue(person_id text, session_id text, channel text, client text,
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
  perform public.access_event(person_id,session_id,channel,client,request,'password_link_issue',folded,'allow','ok',null,
    jsonb_build_object('link_id',link.id,'email',folded,'expires_at',link.expires_at,'revoked_links',revoked),actor_roles);
  return jsonb_build_object('id',link.id,'email',folded,'expires_at',link.expires_at,'revoked_links',revoked);
end $$;
--> statement-breakpoint
create or replace function public.password_link_email(digest bytea) returns text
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
end $$;
--> statement-breakpoint
create or replace function public.password_link_redeem(digest bytea, person_id text, hash text, request uuid) returns jsonb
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
end $$;
--> statement-breakpoint
drop function public.password_link_live(public.password_link);
--> statement-breakpoint
reset role;
--> statement-breakpoint
revoke create on schema public from access_owner;
--> statement-breakpoint
revoke select on public.oauth_revocation from access_owner;
--> statement-breakpoint
drop function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text);
--> statement-breakpoint
grant execute on function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[]) to api_rw;
--> statement-breakpoint
create or replace function public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text) returns public.action_send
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
  -- The API decided with the roles the person had then. A send leaves only while
  -- they are not suspended and still hold every one of them.
  if pending.requested_by_kind='person' and (
    not exists(select from public."user" u where u.id=pending.requested_by and not u.banned)
    or not coalesce((select e.roles from public.audit_event e where e.id=authorized.audit_id)
      <@ array(select jsonb_array_elements_text(public.access_person(pending.requested_by)->'roles')),false)) then
    update public.action_send set status='failed',reason='access_changed',finished_at=observed where id=send;
    return null;
  end if;
  update public.action_send_grant set consumed_at=observed where send_id=send;
  update public.action_send set status='sending',started_at=observed where id=send returning * into pending;
  return pending;
end $$;
--> statement-breakpoint
alter table public.password_link drop column client_id, drop column session_id;
alter table public.action_send_grant drop column asked_at, drop column caller_attributes, drop column caller_key;
delete from public.oauth_revocation where client_id is null;
alter table public.oauth_revocation drop constraint oauth_revocation_scope_check;
alter table public.oauth_revocation alter column client_id set not null;
