-- The owner executes the view's table reads. jobs_rw receives no record
-- table grant, and a hidden latest version must never reveal an older one.
create view public.record_published with (security_barrier = true) as
select
    r.id,
    r.type,
    r.entity_key,
    coalesce((
        select jsonb_object_agg(f.key, f.value)
        from jsonb_each(v.fields) f
        where exists (
            select from jsonb_array_elements(t.fields) declared
            where declared->>'name' = f.key
        )
    ), '{}'::jsonb) as fields,
    v.author,
    r.created_at,
    v.at as updated_at
from public.record r
join public.record_type t on t.name = r.type
join lateral (
    select version.fields, version.author, version.at, version.hidden
    from public.record_version version
    where version.record_id = r.id
    order by version.version desc
    limit 1
) v on true
where t.publish and t.retired_at is null and not v.hidden;
--> statement-breakpoint
revoke all on public.record_published from public, api_rw, jobs_rw, backup_reader;
grant select on public.record_published to jobs_rw;
