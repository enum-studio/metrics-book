grant create on schema public to access_owner;
--> statement-breakpoint
-- Both persisted identities and sign-in facts resolve through the same matcher and union.
create function public.access_person(address text, provider_id text, email_verified boolean,
  domain_verified boolean, groups text[], banned boolean, pending boolean) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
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
revoke all on function public.access_person(text,text,boolean,boolean,text[],boolean,boolean) from public;
--> statement-breakpoint
set local role access_owner;
create or replace function public.access_person(person_id text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce((select public.access_person(u.email,u.provider,u.email_verified_at_sign_in,
    u.domain_verified,u.groups,u.banned,false) from public."user" u where u.id=person_id),
    jsonb_build_object('roles','[]'::jsonb,'attributes','{}'::jsonb,'assignments','[]'::jsonb))
$$;
reset role;
--> statement-breakpoint
create function public.access_preview(address text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  with evaluated as (
    select a.*,public.access_matches(a,address,a.provider,true,true,
      case when a.idp_group is not null then array[a.idp_group] else array[]::text[] end) as possible
    from public.access_assignment a where a.state='active'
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
revoke all on function public.access_preview(text) from public;
--> statement-breakpoint
-- Resource names describe the attempted operation without looking up any target.
set local role access_owner;
drop function public.access_refusal(text,text,text,text,uuid,text,text,text[]);
create function public.access_refusal(person_id text, session_id text, channel text, client text,
  request uuid, outcome text, principal_type text, principal_roles text[], resource_id text) returns void
language sql security definer set search_path = pg_catalog, public as $$
  insert into public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,
    action,resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id)
  values(principal_type,person_id,channel,client,session_id,request,'access_refusal','access',resource_id,'deny',outcome,
    principal_roles,case when principal_type='person' then person_id end,
    case when principal_type='person' then session_id end)
$$;
revoke all on function public.access_refusal(text,text,text,text,uuid,text,text,text[],text) from public;
--> statement-breakpoint
drop function public.access_read(text,text,text,text,uuid);
create function public.access_read(person_id text, session_id text, channel text, client text, request uuid, resource_id text) returns void
language sql security definer set search_path = pg_catalog, public as $$
  select public.access_event(person_id,session_id,channel,client,request,'access_read',resource_id,'allow','ok',null,null)
$$;
revoke all on function public.access_read(text,text,text,text,uuid,text) from public;
reset role;
--> statement-breakpoint
alter function public.access_person(text,text,boolean,boolean,text[],boolean,boolean) owner to access_owner;
alter function public.access_preview(text) owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.access_person(text,text,boolean,boolean,text[],boolean,boolean), public.access_preview(text),
  public.access_refusal(text,text,text,text,uuid,text,text,text[],text), public.access_read(text,text,text,text,uuid,text) to api_rw;
reset role;
