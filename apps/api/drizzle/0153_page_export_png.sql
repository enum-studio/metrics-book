ALTER TABLE "page_export" DROP CONSTRAINT "page_export_format";--> statement-breakpoint
ALTER TABLE "page_export" DROP CONSTRAINT "page_export_file";--> statement-breakpoint
ALTER TABLE "page_export" ADD COLUMN "block" text;--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_block" CHECK (("page_export"."format"='png') = ("page_export"."block" is not null) and ("page_export"."block" is null or "page_export"."block" ~ '^(0|[1-9][0-9]{0,3})[.](0|[1-9][0-9]{0,3})$'));--> statement-breakpoint
ALTER TABLE "page_export" ADD COLUMN "width" integer;--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_width" CHECK (("page_export"."format"='png') = ("page_export"."width" is not null) and ("page_export"."width" is null or "page_export"."width" between 160 and 2000));--> statement-breakpoint
ALTER TABLE "page_export" ADD COLUMN "window_width" integer;--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_window_width" CHECK (("page_export"."format"='png') = ("page_export"."window_width" is not null) and ("page_export"."window_width" is null or "page_export"."window_width" between 320 and 4000));--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_format" CHECK ("page_export"."format" in ('pdf','pptx','png'));--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_file" CHECK ("page_export"."file" is null or ("page_export"."format"='pdf' and octet_length("page_export"."file") between 5 and 20971520 and substring("page_export"."file" from 1 for 5)=decode('255044462d','hex')) or ("page_export"."format"='pptx' and octet_length("page_export"."file") between 4 and 52428800 and substring("page_export"."file" from 1 for 4)=decode('504b0304','hex')) or ("page_export"."format"='png' and octet_length("page_export"."file") between 8 and 20971520 and substring("page_export"."file" from 1 for 8)=decode('89504e470d0a1a0a','hex')));--> statement-breakpoint
-- A block's picture is a page export of one block, named by its place in the
-- page's file, drawn at the width of that block on the reader's screen and laid
-- out for the width of the reader's window. The API inserts all three with the
-- request; the claim hands them to the renderer with the rest of the request.
grant insert(block,width,window_width) on public.page_export to api_rw;
--> statement-breakpoint
create or replace function public.page_export_claim(target uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare item public.page_export; token text;
begin
  token='mb_pg_' || replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','');
  update public.page_export set status='running',grant_digest=sha256(convert_to(token,'UTF8'))
    where id=target and status='pending' and grant_expires_at>clock_timestamp()
    returning * into item;
  if not found then return null; end if;
  return jsonb_build_object('grant',token,'page',item.page,'theme',item.theme,'format',item.format,'filters',item.filters,'datasets',item.datasets,'block',item.block,'width',item.width,'window_width',item.window_width);
end $$;
