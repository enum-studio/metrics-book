-- The earlier function, which asks the view for every name.
create or replace function public.notification_timezone_valid(zone text) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select from pg_timezone_names where name=zone)
$$;
