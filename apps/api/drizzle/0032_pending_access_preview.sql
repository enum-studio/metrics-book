-- A pending invitation is a possible first sign-in, never proof of identity.
grant create on schema public to access_owner;
--> statement-breakpoint
set local role access_owner;
create or replace function public.access_preview(address text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  with evaluated as (
    select a.*,public.access_matches(a,address,a.provider,true,true,
      case when a.idp_group is not null then array[a.idp_group] else array[]::text[] end) as possible
    from public.access_assignment a where a.state='active'
      or (a.state='pending' and a.expires_at>statement_timestamp())
  ), roles as (select distinct unnest(roles) role from evaluated where possible),
  rules as (select id,jsonb_build_object('rule',row_number() over(order by id)-1,
    'assignment_id',id,'revision',revision::text,'roles',roles,'attributes',attributes,
    'matcher',jsonb_strip_nulls(jsonb_build_object('email',email,'domain',domain,'idp_group',idp_group)),
    'outcome',case when possible then 'conditional' else 'no_match' end,
    'requires',array['provider:' || provider] || case when email is not null then array['email_verified']
      when domain is not null then array['domain_verified'] else array['idp_group:' || idp_group] end) as value from evaluated)
  select jsonb_build_object('first_sign_in_requires',array['email_verified'],
    'definite',not exists(select from roles),
    'summary',case when exists(select from roles) then
      'With verified email/domain, possible roles: ' || (select string_agg(role,', ' order by role) from roles) || '. Provider and group requirements still apply as listed.'
      else 'No rule grants roles for this address, with any provider or verification.' end,
    'rules',coalesce((select jsonb_agg(value order by id) from rules),'[]'))
$$;
reset role;
--> statement-breakpoint
revoke create on schema public from access_owner;
