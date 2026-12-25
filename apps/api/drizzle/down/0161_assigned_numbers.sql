-- Reverses 0161. The earlier api reads lists alone, so a number is taken off its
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
