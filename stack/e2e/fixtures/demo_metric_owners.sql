-- Sample ownership for the disposable ecommerce demo database.
-- Run with psql -X -v ON_ERROR_STOP=1 -v seed_demo_metric_owners=1 after publishing.
\set ON_ERROR_STOP on
\if :seed_demo_metric_owners
\else
do $$
begin
  raise exception 'This fixture requires explicit confirmation of a disposable demo database';
end
$$;
\endif

begin;

create temporary table demo_people (
  id text primary key,
  name text not null,
  email text not null unique,
  datasets text[] not null
) on commit drop;

insert into demo_people (id, name, email, datasets) values
  ('demo-business-owner-maya', 'Maya Chen', 'maya.chen@example.com',
   array['ecommerce_sales', 'ecommerce_profit', 'ecommerce_returns']),
  ('demo-business-owner-sam', 'Sam Rivera', 'sam.rivera@example.com',
   array['ecommerce_customers', 'ecommerce_marketing', 'ecommerce_site']),
  ('demo-business-owner-alex', 'Alex Morgan', 'alex.morgan@example.com',
   array['ecommerce_inventory', 'ecommerce_operations']);

create temporary table demo_metrics on commit drop as
select substring(n.id from 8) as metric_key, n.dataset, p.email
from public.catalog_node as n
left join demo_people as p on n.dataset = any(p.datasets)
where n.kind = 'metric'
  and n.template = 'ecommerce@1'
  and not (n.attrs @> '{"hidden":true}'::jsonb);

do $$
begin
  if not exists (select 1 from demo_metrics) then
    raise exception 'Publish the ecommerce sample catalog before seeding owners';
  end if;
  if exists (select 1 from demo_metrics where email is null) then
    raise exception 'Add a sample owner for every ecommerce dataset in the demo';
  end if;
  if exists (
    select 1 from public.catalog_node
    where kind = 'metric' and template is distinct from 'ecommerce@1'
  ) then
    raise exception 'The demo fixture requires an ecommerce-only metric catalog';
  end if;
  if exists (
    select 1
    from public."user" as u
    join demo_people as p on u.email = p.email or u.id = p.id
    where (u.id, u.email, u.name, u.provider)
      is distinct from (p.id, p.email, p.name, 'demo_fixture'::text)
  ) then
    raise exception 'An existing account conflicts with a sample owner';
  end if;
end
$$;

-- Display identities only. No login, session, provider account or access grant.
insert into public."user" (id, name, email, provider)
select id, name, email, 'demo_fixture' from demo_people
on conflict (id) do nothing;

insert into public.metric_owner (metric_key, email, assigned_by)
select metric_key, email, 'demo-fixture' from demo_metrics
on conflict (metric_key) do nothing;

select
  coalesce(p.name, 'Existing assignment') as business_owner,
  count(*) as metrics
from demo_metrics as m
join public.metric_owner as o using (metric_key)
left join demo_people as p on p.email = o.email
group by 1
order by 1;

commit;
