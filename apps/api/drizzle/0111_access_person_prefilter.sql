-- access_person decided every assignment in the table through access_matches,
-- a function with its own search_path that Postgres neither inlines nor
-- evaluates after cheaper conditions, so a caller reading many people (a
-- team's holders, a question's 500 recipients) paid people times assignments
-- of those calls. With 512 people and 512 assignments on a developer Mac on 3
-- December 2026, one person cost 4 ms and all of them 2 s. The prefilter
-- below is implied by access_matches: the same provider, and for an email
-- assignment the same address under access_fold, whose translate it repeats
-- inline so Postgres evaluates it first (change both together). So the rows
-- access_matches decides, and every answer, are unchanged.
-- The owner replaces its own function, with CREATE on public only meanwhile.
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
