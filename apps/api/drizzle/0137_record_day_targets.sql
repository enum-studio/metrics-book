-- A month set by day has every day. For one metric and split value of an
-- owner-edited period type, a calendar month holds no live day records or all
-- of them, so a missing day can never read as a target of nothing. The check
-- is deferred: a switch hides the month and creates its days one by one, and
-- only the state that would commit counts. It runs as its owner, since the
-- committing role reads no record table through record_apply's grants.
create function public.record_days_complete() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  changed public.record;
  month_start date;
  month_end date;
  held integer;
  missing date;
begin
  select r.* into changed from public.record r
    join public.record_type t on t.name=r.type
    where r.id=new.record_id and r.attach_grain='day'
      and t.edit='owner' and t.attach->>'date'='period';
  if not found then return null; end if;
  -- The lock record_target_check takes, so a hide and a create of the same
  -- metric cannot each see the month as it was before the other.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    pg_catalog.jsonb_build_array('record_period',changed.type,changed.attach_metric)::text,0));
  month_start=pg_catalog.date_trunc('month',changed.attach_from::timestamp)::date;
  month_end=(month_start+interval '1 month')::date-1;
  with live as (
    select r.attach_from from public.record r
      where r.type=changed.type and r.attach_metric=changed.attach_metric
        and r.attach_grain='day' and r.narrow=changed.narrow
        and r.attach_from between month_start and month_end
        and not coalesce((select v.hidden from public.record_version v where v.record_id=r.id
          order by v.version desc limit 1),true)
  )
  select (select pg_catalog.count(*) from live)::integer,
    (select pg_catalog.min(d.day)::date
      from pg_catalog.generate_series(month_start::timestamp,month_end::timestamp,interval '1 day') as d(day)
      where not exists(select from live where live.attach_from=d.day::date))
    into held,missing;
  if held>0 and missing is not null then
    perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.days_incomplete',
      'field','attach_from','value',missing,
      'rule','a target for every day from '||month_start||' to '||month_end||', or for none of them: '
        ||held||' of '||(month_end-month_start+1)||' are set'));
  end if;
  return null;
end $$;
revoke all on function public.record_days_complete() from public;
--> statement-breakpoint
create constraint trigger record_days_complete after insert on public.record_version
  deferrable initially deferred for each row execute function public.record_days_complete();
