CREATE TABLE "page_export" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"page" text NOT NULL,
	"format" text NOT NULL,
	"filters" jsonb NOT NULL,
	"parameter" text,
	"theme" text NOT NULL,
	"requested_by" text NOT NULL,
	"connection" jsonb NOT NULL,
	"datasets" text[] NOT NULL,
	"required_filters" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"file" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '24 hours' NOT NULL,
	"grant_expires_at" timestamp with time zone DEFAULT now() + interval '5 minutes' NOT NULL,
	"grant_digest" "bytea",
	"bearer_digest" "bytea",
	"bearer_expires_at" timestamp with time zone,
	CONSTRAINT "page_export_format" CHECK ("page_export"."format" in ('pdf','pptx')),
	CONSTRAINT "page_export_theme" CHECK ("page_export"."theme" in ('light','dark')),
	CONSTRAINT "page_export_status" CHECK ("page_export"."status" in ('pending','running','done','failed')),
	CONSTRAINT "page_export_reason" CHECK ("page_export"."reason" is null or "page_export"."reason" in ('render_failed','grant_expired','invalid_pdf','too_large')),
	CONSTRAINT "page_export_finished" CHECK (("page_export"."status"='done') = ("page_export"."file" is not null) and ("page_export"."status"='failed') = ("page_export"."reason" is not null)),
	CONSTRAINT "page_export_file" CHECK ("page_export"."file" is null or ("page_export"."format"='pdf' and octet_length("page_export"."file") between 5 and 20971520 and substring("page_export"."file" from 1 for 5)=decode('255044462d','hex')) or ("page_export"."format"='pptx' and octet_length("page_export"."file") between 4 and 52428800 and substring("page_export"."file" from 1 for 4)=decode('504b0304','hex'))),
	CONSTRAINT "page_export_filters" CHECK (jsonb_typeof("page_export"."filters")='object' and octet_length("page_export"."filters"::text)<=65536 and jsonb_typeof("page_export"."required_filters")='array'),
	CONSTRAINT "page_export_expiry" CHECK ("page_export"."expires_at" <= "page_export"."created_at" + interval '24 hours' and "page_export"."grant_expires_at" <= "page_export"."created_at" + interval '5 minutes'),
	CONSTRAINT "page_export_digests" CHECK (("page_export"."grant_digest" is null or octet_length("page_export"."grant_digest")=32) and ("page_export"."bearer_digest" is null or octet_length("page_export"."bearer_digest")=32))
);
--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
revoke all on page_export from public, jobs_rw;
grant select, insert, delete on page_export to api_rw;
grant update(grant_digest,bearer_digest,bearer_expires_at) on page_export to api_rw;
grant update(status,reason,file,grant_digest,bearer_digest) on page_export to jobs_rw;
grant select(id,status,expires_at) on page_export to jobs_rw;
--> statement-breakpoint
create function public.page_export_claim(target uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare item public.page_export; token text;
begin
  token='mb_pg_' || replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','');
  update public.page_export set status='running',grant_digest=sha256(convert_to(token,'UTF8'))
    where id=target and status='pending' and grant_expires_at>clock_timestamp()
    returning * into item;
  if not found then return null; end if;
  return jsonb_build_object('grant',token,'page',item.page,'theme',item.theme,'format',item.format,'filters',item.filters,'datasets',item.datasets);
end $$;
revoke all on function public.page_export_claim(uuid) from public;
grant execute on function public.page_export_claim(uuid) to jobs_rw;

--> statement-breakpoint
create function public.expire_page_exports() returns bigint
language plpgsql security definer set search_path=pg_catalog,public as $$
declare removed bigint;
begin
  update public.page_export set status='failed',reason='grant_expired',grant_digest=null,bearer_digest=null
    where status in ('pending','running') and grant_expires_at<=clock_timestamp();
  delete from public.page_export where expires_at<=clock_timestamp();
  get diagnostics removed=row_count;
  return removed;
end $$;
revoke all on function public.expire_page_exports() from public;
grant execute on function public.expire_page_exports() to jobs_rw;
