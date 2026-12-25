-- An assigned value is a list of text, or one number a policy compares with, such as
-- a refund limit. The bound is what a double holds exactly, so the api, Cerbos and
-- Postgres read the same whole number.
create or replace function public.access_valid_attributes(value jsonb) returns boolean
language plpgsql immutable strict set search_path = pg_catalog, public as $$
declare item jsonb;
begin
  if jsonb_typeof(value) <> 'object' then return false; end if;
  for item in select v from jsonb_each(value) entry(k,v) loop
    if jsonb_typeof(item) = 'number' then
      if abs(item::numeric) > 9007199254740991 then return false; end if;
    elsif jsonb_typeof(item) <> 'array' then return false;
    elsif exists(select from jsonb_array_elements(item) element
      where jsonb_typeof(element) <> 'string') then return false; end if;
  end loop;
  return true;
end $$;
--> statement-breakpoint
-- Lists give their union and numbers the largest. A name that is a list in one
-- matching assignment and a number in another is left out, so whatever reads it
-- finds no value. The rest is as 0111 left it.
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
  assigned as (select e.key,e.value,jsonb_typeof(e.value) kind
    from matches,lateral jsonb_each(attributes) e),
  held as (select a.key,case
      when bool_and(a.kind='number') then to_jsonb(max(case when a.kind='number' then a.value::numeric end))
      when bool_and(a.kind='array') then coalesce(jsonb_agg(distinct v.value) filter (where v.value is not null),'[]')
    end as value
    from assigned a left join lateral jsonb_array_elements(case when a.kind='array' then a.value else '[]' end) v on true
    group by a.key)
  select jsonb_build_object('roles',coalesce((select jsonb_agg(role order by role) from roles),'[]'),
    'attributes',coalesce((select jsonb_object_agg(key,value) from held where value is not null),'{}'),
    'assignments',coalesce((select jsonb_agg(to_jsonb(m) || jsonb_build_object('revision',m.revision::text) order by m.id) from matches m),'[]'))
$$;
reset role;
revoke create on schema public from access_owner;
