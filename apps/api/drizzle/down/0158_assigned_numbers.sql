-- Reverses 0158. The earlier api reads lists alone, so a number is taken off its
-- assignment and the person no longer has that value. A send that was asked for with
-- one then ends when the sender takes it.
-- The lock every change of access takes first, and the old check in the same
-- statements: whoever changes an assignment now waits, and is then held to lists.
select public.lock_access_state();
set local role access_owner;
-- A name that is a list in one assignment and a number in another gave nobody who
-- has both a value. Without the number the list would count again, so an admin says
-- first which one is meant.
do $$
declare mixed text;
begin
  select string_agg(distinct format('%I',n.key),', ') into mixed
    from public.access_assignment a,lateral jsonb_each(a.attributes) n
    where a.state<>'revoked' and jsonb_typeof(n.value)='number' and exists(
      select from public.access_assignment b where b.state<>'revoked'
        and jsonb_typeof(b.attributes->n.key)='array');
  if mixed is not null then
    raise exception 'Assigned values % are a number in one assignment and a list in another. Make each a list, or remove it, then go down again',mixed
      using errcode='23514',constraint='access_assignment_attributes_check';
  end if;
end $$;
-- The update runs access_assignment_person_check on each row it changes. An active
-- address whose person has another address now, or no verified one, fails it, though
-- its number has nothing to do with that. So those are named first.
do $$
declare stale text; lost record;
begin
  select string_agg(a.id::text,', ' order by a.id) into stale
    from public.access_assignment a
    where a.state='active' and a.email is not null
      and jsonb_path_exists(a.attributes,'$.* ? (@.type()=="number")')
      and not exists(select from public."user" u where u.id=a.accepted_user_id
        and u.email_verified_at_sign_in and u.provider=a.provider
        and public.access_fold(u.email)=public.access_fold(a.email));
  if stale is not null then
    raise exception 'Assignments % hold a number and an address their person no longer signs in with, so they cannot be changed. Revoke each, then go down again',stale
      using errcode='23514',constraint='access_assignment_person_check';
  end if;
  for lost in select a.id,string_agg(format('%I',n.key),', ' order by n.key) as names
    from public.access_assignment a,lateral jsonb_each(a.attributes) n
    where jsonb_typeof(n.value)='number' group by a.id order by a.id
  loop
    raise notice 'Assignment % loses the number of %',lost.id,lost.names;
  end loop;
end $$;
update public.access_assignment a set revision=a.revision+1,
  attributes=(select coalesce(jsonb_object_agg(e.key,e.value) filter (where jsonb_typeof(e.value)<>'number'),'{}')
    from jsonb_each(a.attributes) e)
  where jsonb_path_exists(a.attributes,'$.* ? (@.type()=="number")');
reset role;
create or replace function public.access_valid_attributes(value jsonb) returns boolean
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
grant create on schema public to access_owner;
set local role access_owner;
create or replace function public.access_person(address text, provider_id text, email_verified boolean,
  domain_verified boolean, groups text[], banned boolean, pending boolean) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  with matches as (
    select a.* from public.access_assignment a
    where a.provider=provider_id
      and (a.email is null or a.domain is not null or a.idp_group is not null
        or pg_catalog.translate(a.email,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')
          =pg_catalog.translate(address,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'))
      and public.access_matches(a,address,provider_id,email_verified,domain_verified,groups)
      and ((a.state='active' and not banned)
        or (pending and a.state='pending' and a.expires_at > statement_timestamp()
          and email_verified and (not banned or a.claim_kind='recovery')))
  ), roles as (select distinct unnest(roles) role from matches),
  attributes as (select e.key,jsonb_agg(distinct v.value) vals from matches,
    lateral jsonb_each(attributes) e,lateral jsonb_array_elements(e.value) v group by e.key),
  attribute_keys as (select distinct e.key from matches,lateral jsonb_each(attributes) e)
  select jsonb_build_object('roles',coalesce((select jsonb_agg(role order by role) from roles),'[]'),
    'attributes',coalesce((select jsonb_object_agg(k.key,coalesce(a.vals,'[]'))
      from attribute_keys k left join attributes a using(key)),'{}'),
    'assignments',coalesce((select jsonb_agg(to_jsonb(m) || jsonb_build_object('revision',m.revision::text) order by m.id) from matches m),'[]'))
$$;
reset role;
revoke create on schema public from access_owner;
--> statement-breakpoint
create or replace function public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text) returns public.action_send
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare pending public.action_send; authorized public.action_send_grant; observed timestamptz; person jsonb;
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
  -- The API decided with the roles the person had then; the assigned values are
  -- those the enqueue read right after. A send leaves only while they are not
  -- suspended and still hold all of them.
  if pending.requested_by_kind='person' then
    person=public.access_person(pending.requested_by);
    if not exists(select from public."user" u where u.id=pending.requested_by and not u.banned)
      or not coalesce((select e.roles from public.audit_event e where e.id=authorized.audit_id)
        <@ array(select jsonb_array_elements_text(person->'roles')),false)
      or (pending.requested_attributes is not null
        and not coalesce(pending.requested_attributes <@ (person->'attributes'),false)) then
      update public.action_send set status='failed',reason='access_changed',finished_at=observed where id=send;
      return null;
    end if;
  end if;
  -- One that waits for a release stays pending until it has a live one.
  if pending.needs_release and (pending.released_until is null or pending.released_until <= observed) then
    return null;
  end if;
  update public.action_send_grant set consumed_at=observed where send_id=send;
  update public.action_send set status='sending',started_at=observed where id=send returning * into pending;
  return pending;
end $$;
