grant create on schema public to access_owner;
set local role access_owner;
create or replace function public.access_person(address text, provider_id text, email_verified boolean,
  domain_verified boolean, groups text[], banned boolean, pending boolean) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  with matches as (
    select a.* from public.access_assignment a
    where public.access_matches(a,address,provider_id,email_verified,domain_verified,groups)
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
