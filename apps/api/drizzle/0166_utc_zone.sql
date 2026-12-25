-- 'UTC' is the default, so nearly every row holds it, and pg_timezone_names reads
-- every zone file for each row it is asked about: about 90 ms a row, which a
-- restore pays for every person. CASE, so the view is read only for another name.
create or replace function public.notification_timezone_valid(zone text) returns boolean
language sql stable set search_path=pg_catalog as $$
  select case when zone='UTC' then true
    else exists(select from pg_timezone_names where name=zone) end
$$;
