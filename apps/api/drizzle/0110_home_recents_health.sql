CREATE TABLE "home_preference" (
	"user_id" text PRIMARY KEY NOT NULL,
	"attention" text[] DEFAULT '{alerts,data_health}'::text[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "home_preference_attention_check" CHECK ("home_preference"."attention" <@ array['alerts','data_health','no_description','budget_missing']::text[] and cardinality("home_preference"."attention") <= 4 and array_position("home_preference"."attention", null) is null)
);
--> statement-breakpoint
CREATE TABLE "recent_visit" (
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recent_visit_pkey" PRIMARY KEY("user_id","kind","target"),
	CONSTRAINT "recent_visit_kind_check" CHECK ("recent_visit"."kind" in ('metric','page','report','dataset','model','term','source')),
	CONSTRAINT "recent_visit_target_check" CHECK (char_length("recent_visit"."target") >= 1 and char_length("recent_visit"."target") <= 1024 and "recent_visit"."target" !~ '[[:cntrl:]\\]' and case "recent_visit"."kind"
    when 'metric' then char_length("recent_visit"."target") <= 200 and "recent_visit"."target" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "recent_visit"."target" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "recent_visit"."target" like '%.html' and strpos("recent_visit"."target", '..') = 0 and "recent_visit"."target" !~ '(^|/)[.]?(/|$)'
    when 'dataset' then "recent_visit"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then "recent_visit"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then "recent_visit"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then "recent_visit"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then "recent_visit"."target" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end)
);
--> statement-breakpoint
ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_bucket_check";--> statement-breakpoint
ALTER TABLE "home_preference" ADD CONSTRAINT "home_preference_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recent_visit" ADD CONSTRAINT "recent_visit_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recent_visit_user_at_idx" ON "recent_visit" USING btree ("user_id","at");--> statement-breakpoint
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request','question','question_answer','question_verify','recent_visit'));--> statement-breakpoint
-- What a person opened and their home's choices
-- (docs/specs/2026-11-30-catalog-filters-and-home.md, H1 and H3). A person
-- keeps their newest 30 visits: each visit trims the rest.
create function public.recent_visit_trim() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  delete from public.recent_visit v
   where v.user_id=new.user_id
     and (v.kind, v.target) not in (
       select k.kind, k.target from public.recent_visit k
        where k.user_id=new.user_id
        order by k.at desc, k.kind, k.target
        limit 30);
  return null;
end $$;
--> statement-breakpoint
revoke all on function public.recent_visit_trim() from public;
--> statement-breakpoint
create trigger recent_visit_trim after insert or update of at on public.recent_visit
  for each row execute function public.recent_visit_trim();
--> statement-breakpoint
REVOKE ALL ON public.recent_visit, public.home_preference FROM PUBLIC, api_rw, jobs_rw, audit_writer, sync_grant_consumer;
--> statement-breakpoint
GRANT SELECT, INSERT (user_id, kind, target, at), UPDATE (at) ON public.recent_visit TO api_rw;
--> statement-breakpoint
GRANT SELECT, INSERT (user_id, attention, updated_at), UPDATE (attention, updated_at) ON public.home_preference TO api_rw;
--> statement-breakpoint
GRANT SELECT ON public.recent_visit, public.home_preference TO backup_reader;
