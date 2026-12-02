CREATE TABLE "saved_view" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"page_path" text NOT NULL,
	"name" text NOT NULL,
	"search_params" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_view_owner_page_name" UNIQUE("user_id","page_path","name"),
	CONSTRAINT "saved_view_name" CHECK (char_length("saved_view"."name") >= 1 and char_length("saved_view"."name") <= 60 and btrim("saved_view"."name")="saved_view"."name" and "saved_view"."name" !~ '[[:cntrl:]]'),
	CONSTRAINT "saved_view_page_path" CHECK (char_length("saved_view"."page_path") >= 1 and char_length("saved_view"."page_path") <= 512 and "saved_view"."page_path" !~ '[[:cntrl:]\\]' and ('/'||"saved_view"."page_path"||'/') !~ '/([.]{1,2})?/'),
	CONSTRAINT "saved_view_search_params" CHECK (jsonb_typeof("saved_view"."search_params")='object' and octet_length("saved_view"."search_params"::text)<=4096 and jsonb_path_exists("saved_view"."search_params",'strict $.*?(@.type() != "string" && @.type() != "array")'::jsonpath,'{}',true) is false and jsonb_path_exists("saved_view"."search_params",'strict $.*?(@.type() == "array")[*]?(@.type() != "string")'::jsonpath,'{}',true) is false)
);
--> statement-breakpoint
ALTER TABLE "saved_view" ADD CONSTRAINT "saved_view_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- A person's saved views of a page (docs/specs/2026-11-30-web-polish-port.md,
-- D3): the api lists, adds and deletes its caller's own and never changes one.
-- The unique constraint's index serves the owner and page lookup.
REVOKE ALL ON public.saved_view FROM PUBLIC, api_rw, jobs_rw, audit_writer, sync_grant_consumer;
--> statement-breakpoint
GRANT SELECT, DELETE ON public.saved_view TO api_rw;
--> statement-breakpoint
GRANT INSERT (user_id, page_path, name, search_params) ON public.saved_view TO api_rw;
--> statement-breakpoint
GRANT SELECT ON public.saved_view TO backup_reader;--> statement-breakpoint
-- One person keeps at most 100 views; the api answers views.limit_reached.
create function public.saved_view_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  -- Serialize creations for one owner so concurrent requests cannot overrun the cap.
  perform from public."user" where id=new.user_id for no key update;
  if (select count(*) from public.saved_view where user_id=new.user_id)>=100 then
    raise exception 'Saved view limit reached'
      using errcode='23514',constraint='saved_view_limit';
  end if;
  return new;
end $$;
--> statement-breakpoint
revoke all on function public.saved_view_guard() from public;
--> statement-breakpoint
create trigger saved_view_guard before insert on public.saved_view
  for each row execute function public.saved_view_guard();
