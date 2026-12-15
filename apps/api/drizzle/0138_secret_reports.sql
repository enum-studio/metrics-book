CREATE TABLE "secret_report" (
	"container" text PRIMARY KEY NOT NULL,
	"commit" text NOT NULL,
	"key_mark" text NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	CONSTRAINT "secret_report_shape_check" CHECK ("secret_report"."container" in ('api', 'jobs') and "secret_report"."commit" ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' and "secret_report"."key_mark" ~ '^[0-9a-f]{4}$')
);
--> statement-breakpoint
CREATE TABLE "secret_report_item" (
	"container" text NOT NULL,
	"name" text NOT NULL,
	"state" text NOT NULL,
	"hint" text,
	"change_mark" text,
	"since" timestamp with time zone,
	"since_exact" boolean NOT NULL,
	"maybe_since" timestamp with time zone,
	CONSTRAINT "secret_report_item_container_name_pk" PRIMARY KEY("container","name"),
	CONSTRAINT "secret_report_item_shape_check" CHECK ("secret_report_item"."name" ~ '^[A-Z][A-Z0-9_]*$' and char_length("secret_report_item"."name") <= 200 and "secret_report_item"."state" in ('set', 'missing') and ("secret_report_item"."hint" is null or ("secret_report_item"."state" = 'set' and "secret_report_item"."hint" ~ '^[A-Za-z0-9_-]{4}$')) and ("secret_report_item"."change_mark" is null or "secret_report_item"."change_mark" ~ '^[0-9a-f]{4}$')),
	CONSTRAINT "secret_report_item_dates_check" CHECK (("secret_report_item"."change_mark" is null or "secret_report_item"."since" is not null) and ("secret_report_item"."state" = 'missing' or "secret_report_item"."change_mark" is not null or "secret_report_item"."since" is null) and ("secret_report_item"."since" is not null or (not "secret_report_item"."since_exact" and "secret_report_item"."maybe_since" is null)))
);
--> statement-breakpoint
ALTER TABLE "secret_report_item" ADD CONSTRAINT "secret_report_item_container_secret_report_container_fk" FOREIGN KEY ("container") REFERENCES "public"."secret_report"("container") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- One container's report on its own secrets, replacing its last one. The
-- container is the login that called, never an argument, and every date is this
-- clock's. A change mark is a keyed 16-bit digest, so this compares values
-- without ever receiving one. It returns nothing, and its refusals are fixed
-- sentences: a constraint's own message would quote the row, hint included.
create function public.secret_report_write(commit text, key_mark text, items jsonb)
returns void language plpgsql security definer
set search_path=pg_catalog,pg_temp as $$
declare
  reporter constant text := case session_user
    when 'api_rw' then 'api' when 'jobs_rw' then 'jobs' end;
  -- The secret the container derives its marks' key from.
  key_name constant text := case reporter
    when 'api' then 'AUTH_SECRET' when 'jobs' then 'DATABASE_URL' end;
  stored public.secret_report;
  now_at timestamptz;
  unchanged boolean;
  key_changed boolean;
begin
  if reporter is null then
    raise exception 'secret_report.role: only api_rw and jobs_rw report'
      using errcode='insufficient_privilege';
  end if;
  if secret_report_write.items is null
    or pg_catalog.jsonb_array_length(secret_report_write.items) > 1000 then
    raise exception 'secret_report.refused: the report is not in the form this table keeps'
      using errcode='check_violation';
  end if;
  select * into stored from public.secret_report r
    where r.container=reporter for update;
  -- After the lock, so a report that waited for another is not dated before it.
  now_at := pg_catalog.clock_timestamp();
  unchanged := stored.commit is not distinct from secret_report_write.commit
    and stored.key_mark is not distinct from secret_report_write.key_mark
    and not exists (
      select from pg_catalog.jsonb_to_recordset(secret_report_write.items)
          as said(name text, state text, hint text, change_mark text)
        full join (select * from public.secret_report_item i where i.container=reporter) kept
          on kept.name=said.name
        where kept.name is null or said.name is null
          or (said.state, said.hint) is distinct from (kept.state, kept.hint)
          or (said.state='set' and said.change_mark is distinct from kept.change_mark));
  -- A report dated in the future means the clock was set back since: take this
  -- one, or every later report waits for the old time to come round again.
  if now_at >= stored.reported_at
    and now_at < stored.reported_at + interval '1 minute' then
    if unchanged then return; end if;
    raise exception 'secret_report.too_soon: a changed report is taken one minute after the last';
  end if;
  if unchanged then
    update public.secret_report r set reported_at=now_at where r.container=reporter;
    return;
  end if;
  key_changed := stored.key_mark <> secret_report_write.key_mark;
  insert into public.secret_report as r (container, commit, key_mark, reported_at)
    values (reporter, secret_report_write.commit, secret_report_write.key_mark, now_at)
    on conflict (container) do update set commit=excluded.commit,
      key_mark=excluded.key_mark, reported_at=excluded.reported_at;
  delete from public.secret_report_item i where i.container=reporter
    and not exists (
      select from pg_catalog.jsonb_to_recordset(secret_report_write.items) as said(name text)
        where said.name=i.name);
  insert into public.secret_report_item as i
      (container, name, state, hint, change_mark, since, since_exact, maybe_since)
    select reporter, said.name, said.state, said.hint,
        -- A missing secret's last mark waits for its return, but not past a new key.
        case when said.state='set' then said.change_mark
          when not key_changed then kept.change_mark end,
        case seen.what when 'unknown' then null when 'same' then kept.since
          when 'unsure' then kept.since else now_at end,
        case seen.what when 'changed' then true when 'same' then coalesce(kept.since_exact, false)
          when 'unsure' then kept.since_exact else false end,
        case seen.what when 'same' then kept.maybe_since when 'unsure' then now_at end
      from pg_catalog.jsonb_to_recordset(secret_report_write.items)
          as said(name text, state text, hint text, change_mark text)
        left join public.secret_report_item kept
          on kept.container=reporter and kept.name=said.name
        cross join lateral (select case
          -- A missing secret keeps its dates, for when it returns.
          when said.state='missing' then 'same'
          -- Set, but its value never reaches the process that reports.
          when said.change_mark is null then 'unknown'
          when kept.name is null then 'first'
          -- Never seen set before.
          when kept.since is null then 'changed'
          when not key_changed and said.change_mark=kept.change_mark then 'same'
          when not key_changed and kept.change_mark is not null then 'changed'
          -- Every mark changed with the key, which says nothing of the others,
          -- and a missing secret's mark went with the key it was made by.
          when said.name=key_name or said.hint<>kept.hint then 'changed'
          else 'unsure' end) as seen(what)
    on conflict (container, name) do update set state=excluded.state, hint=excluded.hint,
      change_mark=excluded.change_mark, since=excluded.since,
      since_exact=excluded.since_exact, maybe_since=excluded.maybe_since;
exception
  -- The constraints decide what is valid. Their messages quote the row.
  when integrity_constraint_violation or data_exception or cardinality_violation then
    raise exception 'secret_report.refused: the report is not in the form this table keeps'
      using errcode='check_violation';
end $$;
--> statement-breakpoint
revoke all on function public.secret_report_write(text,text,jsonb) from public;
--> statement-breakpoint
grant execute on function public.secret_report_write(text,text,jsonb) to api_rw, jobs_rw;
--> statement-breakpoint
revoke all on table public.secret_report, public.secret_report_item from public;
--> statement-breakpoint
-- The api reads every column but the two marks, and writes none.
grant select (container, commit, reported_at) on public.secret_report to api_rw;
--> statement-breakpoint
grant select (container, name, state, hint, since, since_exact, maybe_since)
  on public.secret_report_item to api_rw;
--> statement-breakpoint
-- backup_reader reads every table the migrator makes (stack/postgres/init).
-- Backups leave these rows out, so pg_dump only locks the tables.
revoke select on table public.secret_report, public.secret_report_item from backup_reader;
--> statement-breakpoint
grant maintain on table public.secret_report, public.secret_report_item to backup_reader;
