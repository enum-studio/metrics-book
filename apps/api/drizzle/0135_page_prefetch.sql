-- A browser can read a page ahead of a click (docs/decisions/page_prefetch.md).
-- prefetch_id marks every audit row of such a read. It changes nothing but
-- usage counts: the rows are written as any read's are, and usage_rollup
-- leaves them out until an 'open_prefetch' row says the person opened the page.
ALTER TABLE "audit_event" ADD COLUMN "prefetch_id" uuid;--> statement-breakpoint
CREATE INDEX "audit_event_prefetch_id_idx" ON "audit_event" USING btree ("prefetch_id") WHERE "audit_event"."prefetch_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "audit_event_open_prefetch_uidx" ON "audit_event" USING btree ("prefetch_id") WHERE "audit_event"."action" = 'open_prefetch';--> statement-breakpoint
-- Not validated: it holds for every new row, reads no old one while it locks
-- the log, and passes over openings a rollback left without their id.
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_open_prefetch_check" CHECK ("audit_event"."action" <> 'open_prefetch' or "audit_event"."prefetch_id" is not null) NOT VALID;--> statement-breakpoint
-- Counts made before this migration stay as they are.
create or replace function public.usage_rollup(settle interval default interval '2 minutes') returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  watermark bigint;
  stop bigint;
  upto bigint;
  scanned integer;
  upserted integer;
  days date[];
  opened bigint[];
  purged_read integer;
  purged_day integer;
  purged_miss integer;
  since timestamptz;
  visit_ids bigint[];
  visit_pages text[];
  nestloop text := pg_catalog.current_setting('enable_nestloop');
  today date := (pg_catalog.clock_timestamp() at time zone 'UTC')::date;
begin
  if settle is null or settle < interval '0' or settle > interval '1 hour' then
    raise exception 'usage_rollup settle must be between 0 and 1 hour'
      using errcode='22023';
  end if;
  -- One rollup at a time; a second caller waits and then finds nothing new.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('public.usage_rollup', 0));
  select s.last_audit_id into watermark from public.usage_rollup_state s where s.id for update;
  -- Stop before the first row too recent to know every earlier id committed.
  select min(e.id) into stop from public.audit_event e
    where e.id>watermark and e.at>=pg_catalog.clock_timestamp()-settle;
  select count(*)::integer, max(b.id) into scanned, upto from (
    select e.id from public.audit_event e
    where e.id>watermark and (stop is null or e.id<stop)
    order by e.id limit 200000
  ) b;
  if upto is null then
    upto := watermark;
    days := '{}';
    upserted := 0;
  else
    -- A read the browser made ahead of a click counts only once the person
    -- opened the page: 'open_prefetch' names it, and its rows then count, each
    -- exactly once, in the run that has both the row and the opening. A page
    -- opened from the hover is counted by its visit, which needs neither.
    select coalesce(array_agg(e.id), '{}') into opened
      from (
        select distinct t.prefetch_id from public.audit_event t
        where t.id>watermark and t.id<=upto and t.prefetch_id is not null
      ) p
      join public.audit_event o on o.prefetch_id=p.prefetch_id
        and o.action='open_prefetch' and o.decision='allow' and o.id<=upto
      join public.audit_event e on e.prefetch_id=p.prefetch_id
        and e.action<>'open_prefetch' and e.id<=upto
        and e.principal_kind=o.principal_kind and e.principal_id=o.principal_id
      where greatest(e.id, o.id)>watermark;
    -- The page each recorded visit opened: one its person was let into, at
    -- the earliest a day before the batch's first visit and at the latest five
    -- minutes after their own. That is the page of that very address, or the
    -- entity page (customers/[id]) whose other segments are the same, as the
    -- api picks it. A visit that finds none counts nothing. Paths are compared
    -- by segment: none is ever read as a pattern.
    -- Materialized, or the smallest time is looked for from the oldest row on.
    with visits as materialized (
      select e.at from public.audit_event e
      where e.id>watermark and e.id<=upto and e.action='record_visit'
    )
    select min(n.at)-interval '1 day' into since from visits n;
    if since is not null then
      -- This runs before anything has analyzed the new rows. A nested loop
      -- chosen on a low estimate would read a day of views for each visit.
      perform pg_catalog.set_config('enable_nestloop', 'off', true);
      with visits as (
        select e.id, e.at, e.principal_id, e.resource_id from public.audit_event e
        where e.id>watermark and e.id<=upto and e.action='record_visit'
          and e.resource_kind='recent_visit' and e.decision='allow' and e.status='ok'
          and e.principal_kind='person' and e.via in ('browser','web')
          and e.impersonation_id is null and starts_with(e.resource_id, 'page:')
      ),
      -- Once each, however often they read.
      viewed as materialized (
        select v.principal_id, v.resource_id, min(v.at) as first_at, max(v.at) as last_at
        from public.audit_event v
        where v.action='view' and v.resource_kind='page' and v.decision='allow'
          and v.principal_id in (select n.principal_id from visits n)
          and v.at>since and v.id<=upto
          and v.principal_kind='person' and v.via in ('browser','web')
          and v.impersonation_id is null
        group by 1, 2
      ),
      visited as (
        select distinct on (n.id) n.id, v.resource_id
        from visits n join viewed v on v.principal_id=n.principal_id
          and v.last_at>n.at-interval '1 day' and v.first_at<=n.at+interval '5 minutes'
        where v.resource_id=n.resource_id
          or (strpos(v.resource_id, '[')>0
            and cardinality(string_to_array(v.resource_id, '/'))=cardinality(string_to_array(n.resource_id, '/'))
            and not exists (
              select from unnest(string_to_array(substr(v.resource_id, 6), '/'),
                  string_to_array(substr(n.resource_id, 6), '/')) as part(page, visit)
                where part.page<>part.visit
                  and (part.visit='' or part.page !~ '^\[[^]]+\]$')))
        order by n.id, (v.resource_id=n.resource_id) desc, v.last_at desc, v.resource_id
      )
      select array_agg(f.id order by f.id), array_agg(f.resource_id order by f.id)
        into visit_ids, visit_pages from visited f;
      perform pg_catalog.set_config('enable_nestloop', nestloop, true);
    end if;
    with seen as materialized (
      select * from unnest(visit_ids, visit_pages) as s(id, page)
    ),
    batch as (
      select e.id, (e.at at time zone 'UTC')::date as day, e.action, e.resource_kind,
        e.resource_id, e.metrics, e.sync_grant_id,
        -- A browser asks for a page's definition and its data, again on each
        -- filter change, and for neither while the tab still holds them. So
        -- those rows say who read the page that day, and the visit the app
        -- records once per opening is what adds a read.
        case when e.action='view' and e.resource_kind='page' and e.via in ('browser','web')
          then 0 else 1 end as reads,
        case
          when e.action='sync_result' then 'sync'
          when e.action='notification_delivery_query' then 'report'
          when e.via in ('browser','web') then 'web'
          when e.via='mcp' then 'mcp'
          when e.via in ('api','cli') then 'api'
        end as door,
        case when e.principal_kind='service_account' or e.via='mcp' then 'agent' else 'person' end as principal_kind,
        case when e.principal_kind='person' and e.via='mcp' then 'mcp:'||e.principal_id else e.principal_id end as principal_id,
        (select min(r collate "C") from unnest(e.roles) r
          where exists (select from public.team_home h where h.role=r)) as team
      from public.audit_event e
      where ((e.id>watermark and e.id<=upto and e.prefetch_id is null) or e.id=any(opened))
        and e.decision='allow'
        and e.principal_kind in ('person','service_account')
        and e.impersonation_id is null and e.preview_actor_id is null
        -- WARM_ACCOUNT_PREFIX; the project schemas refuse an account named so.
        and not (e.principal_kind='service_account' and starts_with(e.principal_id, 'answer_warm_up_'))
        and e.at>=(today-89)::timestamp at time zone 'UTC'
        and (
          (e.action in ('query','describe') and e.resource_kind='dataset' and e.status='ok')
          or (e.action='describe' and e.resource_kind='catalog' and e.status='ok')
          or (e.action='view' and e.resource_kind in ('page','report','model_sql','model_tests'))
          or (e.action='notification_delivery_query' and e.resource_kind in ('dataset','metric') and e.status='ok')
          or (e.action='sync_result' and e.status='ok')
        )
      union all
      select e.id, (e.at at time zone 'UTC')::date, e.action, e.resource_kind,
        s.page, e.metrics, e.sync_grant_id, 1, 'web', e.principal_kind, e.principal_id,
        (select min(r collate "C") from unnest(e.roles) r
          where exists (select from public.team_home h where h.role=r))
      from seen s join public.audit_event e on e.id=s.id
      where e.preview_actor_id is null
        and e.at>=(today-89)::timestamp at time zone 'UTC'
    ),
    mapped as (
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team, b.reads,
        'dataset' as kind, b.resource_id as key
        from batch b where b.resource_kind='dataset'
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team, b.reads,
        'metric', b.resource_id||'.'||m
        from batch b cross join unnest(b.metrics) m
        where b.action in ('query','notification_delivery_query') and b.resource_kind='dataset'
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team, b.reads,
        'metric', b.resource_id
        from batch b where b.resource_kind='metric'
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team, b.reads,
        case split_part(b.resource_id, ':', 1)
          when 'dbt_model' then 'model' else split_part(b.resource_id, ':', 1) end,
        substr(b.resource_id, strpos(b.resource_id, ':')+1)
        from batch b where b.resource_kind='catalog'
          and split_part(b.resource_id, ':', 1) in ('metric','dataset','dbt_model','source')
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team, b.reads,
        'page', substr(b.resource_id, 6)
        from batch b where b.action='record_visit'
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team, b.reads,
        b.resource_kind, substr(b.resource_id, strpos(b.resource_id, ':')+1)
        from batch b where b.action='view' and (
          (b.resource_kind='page' and starts_with(b.resource_id, 'page:'))
          or (b.resource_kind='report' and starts_with(b.resource_id, 'report:')))
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team, b.reads,
        'model', substr(b.resource_id, 11)
        from batch b where b.resource_kind in ('model_sql','model_tests')
          and starts_with(b.resource_id, 'dbt_model:')
      union all
      -- A sync reads the dataset its grant was authorized for.
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team, b.reads,
        'dataset', a.dataset
        from batch b join public.sync_grant g on g.id=b.sync_grant_id
        join public.audit_event a on a.id=g.audit_id
        where b.action='sync_result' and a.dataset is not null
    ),
    valid as (
      select m.* from mapped m
      where m.door is not null and char_length(m.principal_id) between 1 and 200
        and (m.team is null or m.team ~ '^[a-z][a-z0-9_]*$')
        and char_length(m.key) between 1 and 1024 and m.key !~ '[[:cntrl:]\\]'
        and case m.kind
          when 'metric' then char_length(m.key) <= 200 and m.key ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
          when 'page' then m.key !~ '(^|/)([.]{1,2})?(/|$)'
          when 'report' then m.key like '%.html' and strpos(m.key, '..') = 0 and m.key !~ '(^|/)[.]?(/|$)'
          when 'dataset' then m.key ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
          when 'model' then m.key ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
          when 'source' then m.key ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
          else false end
    ),
    summed as (
      select v.day, v.kind, v.key, v.principal_kind, v.principal_id, v.door,
        (array_agg(v.team order by v.id desc))[1] as team, sum(v.reads)::integer as reads
      from valid v group by 1,2,3,4,5,6
    ),
    written as (
      insert into public.usage_read as u
        (day, resource_kind, resource_key, principal_kind, principal_id, door, team, reads)
      select s.day, s.kind, s.key, s.principal_kind, s.principal_id, s.door, s.team, s.reads
      from summed s
      on conflict (day, resource_kind, resource_key, principal_kind, principal_id, door)
        do update set reads=u.reads+excluded.reads, team=excluded.team
      returning u.day
    )
    select count(*)::integer, coalesce(array_agg(distinct w.day), '{}') into upserted, days from written w;
  end if;
  update public.usage_rollup_state set last_audit_id=upto, rolled_at=pg_catalog.clock_timestamp() where id;
  delete from public.usage_day d where d.day=any(days);
  insert into public.usage_day(day, resource_kind, resource_key, door, people, agents, reads)
    select r.day, r.resource_kind, r.resource_key, r.door,
      count(distinct r.principal_id) filter (where r.principal_kind='person'),
      count(distinct r.principal_id) filter (where r.principal_kind='agent'),
      -- Whoever read a page that day read it at least once, recorded or not.
      sum(greatest(r.reads, 1))::integer
    from public.usage_read r where r.day=any(days)
    group by r.day, r.resource_kind, r.resource_key, r.door;
  delete from public.usage_read r where r.day<today-89;
  get diagnostics purged_read = row_count;
  delete from public.usage_day d where d.day<today-399;
  get diagnostics purged_day = row_count;
  delete from public.search_miss m where m.day<today-89;
  get diagnostics purged_miss = row_count;
  return jsonb_build_object(
    'rows_read', scanned,
    'usage_read_upserted', upserted,
    'days_recomputed', cardinality(days),
    'purged', jsonb_build_object('usage_read', purged_read, 'usage_day', purged_day, 'search_miss', purged_miss),
    'watermark', upto);
end $$;
