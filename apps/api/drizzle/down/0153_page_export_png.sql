-- Reverses 0153: a page exports as a PDF or a PowerPoint only, and no block's picture is kept.
create or replace function public.page_export_claim(target uuid) returns jsonb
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
--> statement-breakpoint
delete from public.page_export where format='png';
--> statement-breakpoint
revoke insert(block,width,window_width) on public.page_export from api_rw;
--> statement-breakpoint
ALTER TABLE "page_export" DROP CONSTRAINT "page_export_file";--> statement-breakpoint
ALTER TABLE "page_export" DROP CONSTRAINT "page_export_format";--> statement-breakpoint
ALTER TABLE "page_export" DROP CONSTRAINT "page_export_block";--> statement-breakpoint
ALTER TABLE "page_export" DROP CONSTRAINT "page_export_width";--> statement-breakpoint
ALTER TABLE "page_export" DROP CONSTRAINT "page_export_window_width";--> statement-breakpoint
ALTER TABLE "page_export" DROP COLUMN "block";--> statement-breakpoint
ALTER TABLE "page_export" DROP COLUMN "width";--> statement-breakpoint
ALTER TABLE "page_export" DROP COLUMN "window_width";--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_format" CHECK ("page_export"."format" in ('pdf','pptx'));--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_file" CHECK ("page_export"."file" is null or ("page_export"."format"='pdf' and octet_length("page_export"."file") between 5 and 20971520 and substring("page_export"."file" from 1 for 5)=decode('255044462d','hex')) or ("page_export"."format"='pptx' and octet_length("page_export"."file") between 4 and 52428800 and substring("page_export"."file" from 1 for 4)=decode('504b0304','hex')));
