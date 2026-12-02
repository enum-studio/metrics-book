CREATE TABLE "answer" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"question_id" uuid NOT NULL,
	"author" text,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"verified_by" text,
	CONSTRAINT "answer_body_check" CHECK (char_length("answer"."body") >= 1 and char_length("answer"."body") <= 10000 and translate("answer"."body", chr(10) || chr(9), '') !~ '[[:cntrl:]\u0080-\u009f\u202a-\u202e\u2066-\u2069]'),
	CONSTRAINT "answer_verified_check" CHECK ("answer"."verified_by" is null or "answer"."verified_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "pin" (
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"position" integer NOT NULL,
	"saved_view_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pin_pkey" PRIMARY KEY("user_id","kind","target"),
	CONSTRAINT "pin_kind_check" CHECK ("pin"."kind" in ('metric','page','report','dataset','model','term','source','view')),
	CONSTRAINT "pin_target_check" CHECK (char_length("pin"."target") >= 1 and char_length("pin"."target") <= 1024 and "pin"."target" !~ '[[:cntrl:]\\]' and case "pin"."kind"
    when 'metric' then char_length("pin"."target") <= 200 and "pin"."target" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "pin"."target" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "pin"."target" like '%.html' and strpos("pin"."target", '..') = 0 and "pin"."target" !~ '(^|/)[.]?(/|$)'
    when 'dataset' then "pin"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then "pin"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then "pin"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then "pin"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then "pin"."target" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end),
	CONSTRAINT "pin_position_check" CHECK ("pin"."position" >= 0),
	CONSTRAINT "pin_view_check" CHECK (("pin"."kind" = 'view') = ("pin"."saved_view_id" is not null) and ("pin"."saved_view_id" is null or "pin"."target" = "pin"."saved_view_id"::text))
);
--> statement-breakpoint
CREATE TABLE "question" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_key" text NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"asked_by" text,
	"asked_via" text NOT NULL,
	"asked_client" text,
	"assignee_kind" text NOT NULL,
	"assignee" text,
	"status" text DEFAULT 'open' NOT NULL,
	"docs_state" text DEFAULT 'none' NOT NULL,
	"docs_closed_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "question_resource_kind_check" CHECK ("question"."resource_kind" in ('metric','dataset','page','report')),
	CONSTRAINT "question_resource_key_check" CHECK (char_length("question"."resource_key") >= 1 and char_length("question"."resource_key") <= 1024 and "question"."resource_key" !~ '[[:cntrl:]\\]' and case "question"."resource_kind"
    when 'metric' then char_length("question"."resource_key") <= 200 and "question"."resource_key" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "question"."resource_key" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "question"."resource_key" like '%.html' and strpos("question"."resource_key", '..') = 0 and "question"."resource_key" !~ '(^|/)[.]?(/|$)'
    when 'dataset' then "question"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then "question"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then "question"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then "question"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then "question"."resource_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end),
	CONSTRAINT "question_title_check" CHECK (char_length("question"."title") >= 1 and char_length("question"."title") <= 200 and btrim("question"."title")="question"."title" and "question"."title" !~ '[[:cntrl:]\u202a-\u202e\u2066-\u2069]'),
	CONSTRAINT "question_body_check" CHECK ("question"."body" is null or (char_length("question"."body") >= 1 and char_length("question"."body") <= 10000 and translate("question"."body", chr(10) || chr(9), '') !~ '[[:cntrl:]\u0080-\u009f\u202a-\u202e\u2066-\u2069]')),
	CONSTRAINT "question_asked_via_check" CHECK ("question"."asked_via" in ('web','mcp','cli','api')),
	CONSTRAINT "question_asked_client_check" CHECK ("question"."asked_client" is null or ("question"."asked_via" = 'mcp' and char_length("question"."asked_client") >= 1 and char_length("question"."asked_client") <= 80 and btrim("question"."asked_client")="question"."asked_client" and "question"."asked_client" !~ '[[:cntrl:]]')),
	CONSTRAINT "question_assignee_check" CHECK (case "question"."assignee_kind"
    when 'person' then "question"."assignee" is not null and char_length("question"."assignee") >= 1 and char_length("question"."assignee") <= 128 and "question"."assignee" !~ '[[:cntrl:][:space:]]'
    when 'team' then "question"."assignee" is not null and "question"."assignee" ~ '^[a-z][a-z0-9_]{0,62}$'
    when 'admins' then "question"."assignee" is null
    else false end),
	CONSTRAINT "question_status_check" CHECK ("question"."status" in ('open','answered','verified')),
	CONSTRAINT "question_docs_state_check" CHECK ("question"."docs_state" in ('none','requested','closed')),
	CONSTRAINT "question_docs_closed_by_check" CHECK (("question"."docs_state" = 'closed') = ("question"."docs_closed_by" is not null) and ("question"."docs_closed_by" is null or "question"."docs_closed_by" ~ '^commit:[0-9a-f]{7,64}$' or ("question"."docs_closed_by" !~ '^commit:' and char_length("question"."docs_closed_by") >= 1 and char_length("question"."docs_closed_by") <= 128 and "question"."docs_closed_by" !~ '[[:cntrl:][:space:]]')))
);
--> statement-breakpoint
CREATE TABLE "saved_folder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"parent_id" uuid,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_folder_name_key" UNIQUE NULLS NOT DISTINCT("user_id","parent_id","name"),
	CONSTRAINT "saved_folder_name_check" CHECK (char_length("saved_folder"."name") >= 1 and char_length("saved_folder"."name") <= 60 and btrim("saved_folder"."name")="saved_folder"."name" and "saved_folder"."name" !~ '[[:cntrl:]]'),
	CONSTRAINT "saved_folder_position_check" CHECK ("saved_folder"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "saved_item" (
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"folder_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_item_pkey" PRIMARY KEY("user_id","kind","target"),
	CONSTRAINT "saved_item_kind_check" CHECK ("saved_item"."kind" in ('metric','page','report','dataset','model','term','source')),
	CONSTRAINT "saved_item_target_check" CHECK (char_length("saved_item"."target") >= 1 and char_length("saved_item"."target") <= 1024 and "saved_item"."target" !~ '[[:cntrl:]\\]' and case "saved_item"."kind"
    when 'metric' then char_length("saved_item"."target") <= 200 and "saved_item"."target" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "saved_item"."target" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "saved_item"."target" like '%.html' and strpos("saved_item"."target", '..') = 0 and "saved_item"."target" !~ '(^|/)[.]?(/|$)'
    when 'dataset' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then "saved_item"."target" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end)
);
--> statement-breakpoint
CREATE TABLE "search_miss" (
	"day" date NOT NULL,
	"query" text NOT NULL,
	"door" text NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "search_miss_pkey" PRIMARY KEY("day","query","door"),
	CONSTRAINT "search_miss_query_check" CHECK (char_length("search_miss"."query") >= 1 and char_length("search_miss"."query") <= 80 and "search_miss"."query" = regexp_replace(lower(btrim("search_miss"."query")), '[[:space:]]+', ' ', 'g') and "search_miss"."query" !~ '[[:cntrl:]]'),
	CONSTRAINT "search_miss_door_check" CHECK ("search_miss"."door" in ('web','mcp','api')),
	CONSTRAINT "search_miss_count_check" CHECK ("search_miss"."count" > 0)
);
--> statement-breakpoint
CREATE TABLE "usage_day" (
	"day" date NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_key" text NOT NULL,
	"door" text NOT NULL,
	"people" integer NOT NULL,
	"agents" integer NOT NULL,
	"reads" integer NOT NULL,
	CONSTRAINT "usage_day_pkey" PRIMARY KEY("day","resource_kind","resource_key","door"),
	CONSTRAINT "usage_day_resource_kind_check" CHECK ("usage_day"."resource_kind" in ('metric','dataset','model','source','page','report')),
	CONSTRAINT "usage_day_resource_key_check" CHECK (char_length("usage_day"."resource_key") >= 1 and char_length("usage_day"."resource_key") <= 1024 and "usage_day"."resource_key" !~ '[[:cntrl:]\\]' and case "usage_day"."resource_kind"
    when 'metric' then char_length("usage_day"."resource_key") <= 200 and "usage_day"."resource_key" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "usage_day"."resource_key" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "usage_day"."resource_key" like '%.html' and strpos("usage_day"."resource_key", '..') = 0 and "usage_day"."resource_key" !~ '(^|/)[.]?(/|$)'
    when 'dataset' then "usage_day"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then "usage_day"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then "usage_day"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then "usage_day"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then "usage_day"."resource_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end),
	CONSTRAINT "usage_day_door_check" CHECK ("usage_day"."door" in ('web','mcp','api','report','sync')),
	CONSTRAINT "usage_day_counts_check" CHECK ("usage_day"."people" >= 0 and "usage_day"."agents" >= 0 and "usage_day"."reads" > 0)
);
--> statement-breakpoint
CREATE TABLE "usage_read" (
	"day" date NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_key" text NOT NULL,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"door" text NOT NULL,
	"team" text,
	"reads" integer NOT NULL,
	CONSTRAINT "usage_read_pkey" PRIMARY KEY("day","resource_kind","resource_key","principal_kind","principal_id","door"),
	CONSTRAINT "usage_read_resource_kind_check" CHECK ("usage_read"."resource_kind" in ('metric','dataset','model','source','page','report')),
	CONSTRAINT "usage_read_resource_key_check" CHECK (char_length("usage_read"."resource_key") >= 1 and char_length("usage_read"."resource_key") <= 1024 and "usage_read"."resource_key" !~ '[[:cntrl:]\\]' and case "usage_read"."resource_kind"
    when 'metric' then char_length("usage_read"."resource_key") <= 200 and "usage_read"."resource_key" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "usage_read"."resource_key" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "usage_read"."resource_key" like '%.html' and strpos("usage_read"."resource_key", '..') = 0 and "usage_read"."resource_key" !~ '(^|/)[.]?(/|$)'
    when 'dataset' then "usage_read"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then "usage_read"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then "usage_read"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then "usage_read"."resource_key" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then "usage_read"."resource_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end),
	CONSTRAINT "usage_read_principal_kind_check" CHECK ("usage_read"."principal_kind" in ('person','agent')),
	CONSTRAINT "usage_read_principal_id_check" CHECK (char_length("usage_read"."principal_id") >= 1 and char_length("usage_read"."principal_id") <= 200),
	CONSTRAINT "usage_read_door_check" CHECK ("usage_read"."door" in ('web','mcp','api','report','sync')),
	CONSTRAINT "usage_read_team_check" CHECK ("usage_read"."team" is null or "usage_read"."team" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "usage_read_reads_check" CHECK ("usage_read"."reads" > 0)
);
--> statement-breakpoint
CREATE TABLE "usage_rollup_state" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"last_audit_id" bigint DEFAULT 0 NOT NULL,
	"rolled_at" timestamp with time zone,
	CONSTRAINT "usage_rollup_state_id_check" CHECK ("usage_rollup_state"."id"),
	CONSTRAINT "usage_rollup_state_last_audit_id_check" CHECK ("usage_rollup_state"."last_audit_id" >= 0)
);
--> statement-breakpoint
ALTER TABLE "answer" ADD CONSTRAINT "answer_question_id_question_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."question"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answer" ADD CONSTRAINT "answer_author_user_id_fk" FOREIGN KEY ("author") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answer" ADD CONSTRAINT "answer_verified_by_user_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pin" ADD CONSTRAINT "pin_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pin" ADD CONSTRAINT "pin_saved_view_id_saved_view_id_fk" FOREIGN KEY ("saved_view_id") REFERENCES "public"."saved_view"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question" ADD CONSTRAINT "question_asked_by_user_id_fk" FOREIGN KEY ("asked_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_folder" ADD CONSTRAINT "saved_folder_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_folder" ADD CONSTRAINT "saved_folder_parent_id_saved_folder_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."saved_folder"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_item" ADD CONSTRAINT "saved_item_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_item" ADD CONSTRAINT "saved_item_folder_id_saved_folder_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."saved_folder"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "answer_question_idx" ON "answer" USING btree ("question_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "answer_verified_uidx" ON "answer" USING btree ("question_id") WHERE "answer"."verified_at" is not null;--> statement-breakpoint
CREATE INDEX "pin_saved_view_idx" ON "pin" USING btree ("saved_view_id") WHERE "pin"."saved_view_id" is not null;--> statement-breakpoint
CREATE INDEX "question_resource_idx" ON "question" USING btree ("resource_kind","resource_key","created_at");--> statement-breakpoint
CREATE INDEX "question_asked_by_idx" ON "question" USING btree ("asked_by","created_at");--> statement-breakpoint
CREATE INDEX "question_assignee_idx" ON "question" USING btree ("assignee_kind","assignee","status");--> statement-breakpoint
CREATE INDEX "question_status_idx" ON "question" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "saved_folder_parent_idx" ON "saved_folder" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "saved_item_folder_idx" ON "saved_item" USING btree ("folder_id");--> statement-breakpoint
CREATE INDEX "usage_day_resource_idx" ON "usage_day" USING btree ("resource_kind","resource_key","day");--> statement-breakpoint
CREATE INDEX "usage_read_resource_idx" ON "usage_read" USING btree ("resource_kind","resource_key","day");--> statement-breakpoint
-- Saved things, usage counts, questions and search misses
-- (docs/specs/2026-11-30-saved-usage-questions-adoption.md and
-- docs/decisions/saved_usage_questions.md). A reorder rewrites every
-- position of a person's pins in one transaction, so their uniqueness is
-- checked at commit.
ALTER TABLE public.pin ADD CONSTRAINT pin_position_key UNIQUE (user_id, position) DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
INSERT INTO public.usage_rollup_state(id, last_audit_id) VALUES (true, 0);
--> statement-breakpoint
REVOKE ALL ON public.pin, public.saved_folder, public.saved_item, public.question, public.answer, public.usage_read, public.usage_day, public.usage_rollup_state, public.search_miss FROM PUBLIC, api_rw, jobs_rw, audit_writer, sync_grant_consumer;
--> statement-breakpoint
GRANT SELECT, DELETE ON public.pin, public.saved_folder, public.saved_item, public.question, public.answer TO api_rw;
--> statement-breakpoint
GRANT INSERT (user_id, kind, target, position, saved_view_id), UPDATE (position) ON public.pin TO api_rw;
--> statement-breakpoint
GRANT INSERT (user_id, parent_id, name, position), UPDATE (parent_id, name, position) ON public.saved_folder TO api_rw;
--> statement-breakpoint
GRANT INSERT (user_id, kind, target, folder_id), UPDATE (folder_id) ON public.saved_item TO api_rw;
--> statement-breakpoint
-- status is the answer_status trigger's alone: no INSERT or UPDATE of it.
GRANT INSERT (resource_kind, resource_key, title, body, asked_by, asked_via, asked_client, assignee_kind, assignee), UPDATE (title, body, assignee_kind, assignee, docs_state, docs_closed_by, updated_at) ON public.question TO api_rw;
--> statement-breakpoint
GRANT INSERT (question_id, author, body), UPDATE (body, edited_at, verified_at, verified_by) ON public.answer TO api_rw;
--> statement-breakpoint
-- Only usage_rollup() writes the usage tables; the api reads counts.
GRANT SELECT ON public.usage_read, public.usage_day TO api_rw;
--> statement-breakpoint
-- The api reports when the rollup last ran; the watermark stays the rollup's.
GRANT SELECT (rolled_at) ON public.usage_rollup_state TO api_rw;
--> statement-breakpoint
-- The search service records a miss; only the admin usage report service reads.
GRANT SELECT, INSERT (day, query, door, count), UPDATE (count) ON public.search_miss TO api_rw;
--> statement-breakpoint
GRANT SELECT ON public.pin, public.saved_folder, public.saved_item, public.question, public.answer, public.usage_read, public.usage_day, public.usage_rollup_state, public.search_miss TO backup_reader;
--> statement-breakpoint
-- A person keeps at most 50 pins, and a view pin names one of their own views.
create function public.pin_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  -- Serialize one owner's writes so concurrent requests cannot overrun the cap.
  perform from public."user" where id=new.user_id for no key update;
  if new.saved_view_id is not null and not exists (
    select from public.saved_view where id=new.saved_view_id and user_id=new.user_id
  ) then
    raise exception 'A view pin names another person''s view'
      using errcode='23514',constraint='pin_view_owner';
  end if;
  if tg_op='INSERT' and (select count(*) from public.pin where user_id=new.user_id)>=50 then
    raise exception 'Pin limit reached'
      using errcode='23514',constraint='pin_limit';
  end if;
  return new;
end $$;
--> statement-breakpoint
revoke all on function public.pin_guard() from public;
--> statement-breakpoint
create trigger pin_guard before insert or update of user_id, saved_view_id on public.pin
  for each row execute function public.pin_guard();
--> statement-breakpoint
-- Folders nest three deep under their own owner's folders, without a cycle,
-- and a person keeps at most 100.
create function public.saved_folder_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  above integer;
  below integer := 0;
  cycle boolean := false;
begin
  perform from public."user" where id=new.user_id for no key update;
  if tg_op='INSERT' and (select count(*) from public.saved_folder where user_id=new.user_id)>=100 then
    raise exception 'Saved folder limit reached'
      using errcode='23514',constraint='saved_folder_limit';
  end if;
  if new.parent_id is null then
    above := 0;
  else
    if not exists (select from public.saved_folder where id=new.parent_id and user_id=new.user_id) then
      raise exception 'A folder''s parent belongs to its owner'
        using errcode='23514',constraint='saved_folder_parent_owner';
    end if;
    -- The parent and its ancestors; stored folders form no cycle, and the
    -- level bound stops the walk regardless.
    with recursive chain(id, parent_id, level) as (
      select f.id, f.parent_id, 1 from public.saved_folder f where f.id=new.parent_id
      union all
      select f.id, f.parent_id, c.level+1 from public.saved_folder f
        join chain c on f.id=c.parent_id where c.level<101
    )
    select count(*), coalesce(bool_or(id=new.id), false) into above, cycle from chain;
    if cycle then
      raise exception 'A folder cannot move into itself or its own sub-folder'
        using errcode='23514',constraint='saved_folder_cycle';
    end if;
  end if;
  if tg_op='UPDATE' then
    with recursive subtree(id, level) as (
      select f.id, 1 from public.saved_folder f where f.parent_id=new.id
      union all
      select f.id, s.level+1 from public.saved_folder f
        join subtree s on f.parent_id=s.id where s.level<101
    )
    select coalesce(max(level), 0) into below from subtree;
  end if;
  if above+1+below>3 then
    raise exception 'Folders nest at most three deep'
      using errcode='23514',constraint='saved_folder_depth';
  end if;
  return new;
end $$;
--> statement-breakpoint
revoke all on function public.saved_folder_guard() from public;
--> statement-breakpoint
create trigger saved_folder_guard before insert or update of user_id, parent_id on public.saved_folder
  for each row execute function public.saved_folder_guard();
--> statement-breakpoint
-- A saved item sits in one of its owner's folders, and a person keeps at most 500.
create function public.saved_item_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  perform from public."user" where id=new.user_id for no key update;
  if new.folder_id is not null and not exists (
    select from public.saved_folder where id=new.folder_id and user_id=new.user_id
  ) then
    raise exception 'A saved item sits in its owner''s folder'
      using errcode='23514',constraint='saved_item_folder_owner';
  end if;
  if tg_op='INSERT' and (select count(*) from public.saved_item where user_id=new.user_id)>=500 then
    raise exception 'Saved item limit reached'
      using errcode='23514',constraint='saved_item_limit';
  end if;
  return new;
end $$;
--> statement-breakpoint
revoke all on function public.saved_item_guard() from public;
--> statement-breakpoint
create trigger saved_item_guard before insert or update of user_id, folder_id on public.saved_item
  for each row execute function public.saved_item_guard();
--> statement-breakpoint
-- One person asks at most 50 questions in any 24 hours.
create function public.question_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if new.asked_by is not null then
    perform from public."user" where id=new.asked_by for no key update;
    if (select count(*) from public.question
        where asked_by=new.asked_by and created_at>pg_catalog.now()-interval '24 hours')>=50 then
      raise exception 'Question rate reached'
        using errcode='23514',constraint='question_rate';
    end if;
  end if;
  return new;
end $$;
--> statement-breakpoint
revoke all on function public.question_guard() from public;
--> statement-breakpoint
create trigger question_guard before insert on public.question
  for each row execute function public.question_guard();
--> statement-breakpoint
-- A question is verified when it has a verified answer, answered when it has
-- any answer, and open otherwise. The api cannot write status itself.
create function public.answer_status() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  asked uuid := case when tg_op='DELETE' then old.question_id else new.question_id end;
begin
  update public.question q set
    status=case
      when exists (select from public.answer a where a.question_id=asked and a.verified_at is not null) then 'verified'
      when exists (select from public.answer a where a.question_id=asked) then 'answered'
      else 'open' end,
    updated_at=pg_catalog.now()
  where q.id=asked;
  return null;
end $$;
--> statement-breakpoint
revoke all on function public.answer_status() from public;
--> statement-breakpoint
create trigger answer_status after insert or delete or update of verified_at on public.answer
  for each row execute function public.answer_status();
--> statement-breakpoint
-- The usage rollup (docs/decisions/saved_usage_questions.md has the mapping).
-- jobs_rw runs it and reads nothing of audit_event itself. It reads the
-- allowed, completed reads after its watermark, at most 200000 audit rows a
-- run, and only rows older than `settle`, so an audit insert still in flight
-- is not skipped. It adds them to usage_read, recomputes usage_day for the
-- days it touched, and purges past retention. Days are UTC calendar days.
create function public.usage_rollup(settle interval default interval '2 minutes') returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  watermark bigint;
  stop bigint;
  upto bigint;
  scanned integer;
  upserted integer;
  days date[];
  purged_read integer;
  purged_day integer;
  purged_miss integer;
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
    with batch as (
      select e.id, (e.at at time zone 'UTC')::date as day, e.action, e.resource_kind,
        e.resource_id, e.metrics, e.sync_grant_id,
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
      where e.id>watermark and e.id<=upto
        and e.decision='allow'
        and e.principal_kind in ('person','service_account')
        and e.impersonation_id is null and e.preview_actor_id is null
        and e.at>=(today-89)::timestamp at time zone 'UTC'
        and (
          (e.action in ('query','describe') and e.resource_kind='dataset' and e.status='ok')
          or (e.action='describe' and e.resource_kind='catalog' and e.status='ok')
          or (e.action='view' and e.resource_kind in ('page','report','model_sql','model_tests'))
          or (e.action='notification_delivery_query' and e.resource_kind in ('dataset','metric') and e.status='ok')
          or (e.action='sync_result' and e.status='ok')
        )
    ),
    mapped as (
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team,
        'dataset' as kind, b.resource_id as key
        from batch b where b.resource_kind='dataset'
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team,
        'metric', b.resource_id||'.'||m
        from batch b cross join unnest(b.metrics) m
        where b.action in ('query','notification_delivery_query') and b.resource_kind='dataset'
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team,
        'metric', b.resource_id
        from batch b where b.resource_kind='metric'
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team,
        case split_part(b.resource_id, ':', 1)
          when 'dbt_model' then 'model' else split_part(b.resource_id, ':', 1) end,
        substr(b.resource_id, strpos(b.resource_id, ':')+1)
        from batch b where b.resource_kind='catalog'
          and split_part(b.resource_id, ':', 1) in ('metric','dataset','dbt_model','source')
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team,
        b.resource_kind, substr(b.resource_id, strpos(b.resource_id, ':')+1)
        from batch b where b.action='view' and (
          (b.resource_kind='page' and starts_with(b.resource_id, 'page:'))
          or (b.resource_kind='report' and starts_with(b.resource_id, 'report:')))
      union all
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team,
        'model', substr(b.resource_id, 11)
        from batch b where b.resource_kind in ('model_sql','model_tests')
          and starts_with(b.resource_id, 'dbt_model:')
      union all
      -- A sync reads the dataset its grant was authorized for.
      select b.id, b.day, b.door, b.principal_kind, b.principal_id, b.team,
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
        (array_agg(v.team order by v.id desc))[1] as team, count(*)::integer as reads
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
      sum(r.reads)::integer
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
--> statement-breakpoint
revoke all on function public.usage_rollup(interval) from public;
--> statement-breakpoint
grant execute on function public.usage_rollup(interval) to jobs_rw;
