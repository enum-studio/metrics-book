CREATE TABLE "record_publish_change" (
	"type" text PRIMARY KEY NOT NULL,
	"version" bigint NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	"requested_version" bigint DEFAULT 0 NOT NULL,
	"served_version" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "record_publish_change_version_check" CHECK ("record_publish_change"."version" >= 1 and "record_publish_change"."requested_version" >= 0 and "record_publish_change"."requested_version" <= "record_publish_change"."version" and "record_publish_change"."served_version" >= 0 and "record_publish_change"."served_version" <= "record_publish_change"."version" and length("record_publish_change"."type") <= 256)
);
--> statement-breakpoint
-- A saved target reaches the plan in minutes, not at the next chain
-- (docs/decisions/budgets.md, "A saved target is served in minutes"). Every new
-- version of a record of a published type raises its type's version here, in
-- the writer's transaction, so the worker sees the change once it commits and
-- never before. The notify, with no payload, wakes the idle worker at that
-- commit; Postgres sends one per transaction, however many records it wrote.
-- The worker asks for one run per type once the type has been quiet for a
-- second. record_apply writes record_version as its owner, so this runs as
-- that owner and api_rw holds no right on the table.
create function public.record_publish_change_note() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
  insert into public.record_publish_change as change(type,version,changed_at)
    select r.type,1,pg_catalog.clock_timestamp()
    from public.record r join public.record_type t on t.name=r.type
    where r.id=new.record_id and t.publish
  on conflict (type) do update
    set version=change.version+1,changed_at=excluded.changed_at;
  if found then
    perform pg_catalog.pg_notify('record_publish_change', '');
  end if;
  return null;
end $$;
revoke all on function public.record_publish_change_note() from public;
--> statement-breakpoint
create trigger record_publish_change_note after insert on public.record_version
for each row execute function public.record_publish_change_note();
--> statement-breakpoint
revoke all on public.record_publish_change from public, api_rw, jobs_rw;
-- The worker reads what changed and marks what it asked for and what a publish
-- served; it never raises a version or names a type that did not change.
grant select, update(requested_version, served_version) on public.record_publish_change to jobs_rw;
