ALTER TABLE "saved_item" DROP CONSTRAINT "saved_item_kind_check";--> statement-breakpoint
ALTER TABLE "saved_item" DROP CONSTRAINT "saved_item_target_check";--> statement-breakpoint
ALTER TABLE "saved_item" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "saved_item" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "saved_item" ADD COLUMN "page_path" text;--> statement-breakpoint
ALTER TABLE "saved_item" ADD COLUMN "block_place" text;--> statement-breakpoint
ALTER TABLE "saved_item" ADD COLUMN "block_key" text;--> statement-breakpoint
ALTER TABLE "saved_item" ADD COLUMN "filters" jsonb;--> statement-breakpoint
ALTER TABLE "saved_item" ADD CONSTRAINT "saved_item_position_check" CHECK ("saved_item"."position" >= 0);--> statement-breakpoint
ALTER TABLE "saved_item" ADD CONSTRAINT "saved_item_name_check" CHECK ("saved_item"."name" is null or (char_length("saved_item"."name") >= 1 and char_length("saved_item"."name") <= 60 and btrim("saved_item"."name")="saved_item"."name" and "saved_item"."name" !~ '[[:cntrl:]]'));--> statement-breakpoint
ALTER TABLE "saved_item" ADD CONSTRAINT "saved_item_block_check" CHECK (("saved_item"."kind" = 'block') = ("saved_item"."page_path" is not null and "saved_item"."block_place" is not null and "saved_item"."block_key" is not null)
        and ("saved_item"."kind" = 'block' or "saved_item"."filters" is null)
        and ("saved_item"."page_path" is null or (char_length("saved_item"."page_path") between 1 and 512 and "saved_item"."page_path" !~ '[[:cntrl:]\\]' and ('/'||"saved_item"."page_path"||'/') !~ '/([.]{1,2})?/'))
        and ("saved_item"."block_place" is null or "saved_item"."block_place" ~ '^[0-9]{1,4}[.][0-9]{1,4}$')
        and ("saved_item"."block_key" is null or "saved_item"."block_key" ~ '^[0-9a-f]{64}$')
        and ("saved_item"."filters" is null or (jsonb_typeof("saved_item"."filters") = 'object' and octet_length("saved_item"."filters"::text) <= 8192)));--> statement-breakpoint
ALTER TABLE "saved_item" ADD CONSTRAINT "saved_item_kind_check" CHECK ("saved_item"."kind" in ('metric','page','report','dataset','model','term','source','block'));--> statement-breakpoint
ALTER TABLE "saved_item" ADD CONSTRAINT "saved_item_target_check" CHECK (("saved_item"."kind" = 'block' and "saved_item"."target" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') or (char_length("saved_item"."target") >= 1 and char_length("saved_item"."target") <= 1024 and "saved_item"."target" !~ '[[:cntrl:]\\]' and case "saved_item"."kind"
    when 'metric' then char_length("saved_item"."target") <= 200 and "saved_item"."target" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "saved_item"."target" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "saved_item"."target" like '%.html' and strpos("saved_item"."target", '..') = 0 and "saved_item"."target" !~ '(^|/)[.]?(/|$)'
    when 'dataset' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then "saved_item"."target" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end));--> statement-breakpoint
-- Your space (docs/specs/2026-12-10-your-space.md, Y4): existing items keep
-- the order the Saved screen listed them in, oldest first in each folder.
UPDATE public.saved_item s SET position = o.position
  FROM (SELECT user_id, kind, target,
               (row_number() OVER (PARTITION BY user_id, folder_id ORDER BY created_at, kind, target) - 1)::int AS position
          FROM public.saved_item) o
 WHERE s.user_id = o.user_id AND s.kind = o.kind AND s.target = o.target;--> statement-breakpoint
-- The api writes a block's columns once, when the person adds it, and may
-- later change only where an item sits, its order and its name.
GRANT INSERT (position, name, page_path, block_place, block_key, filters), UPDATE (position, name) ON public.saved_item TO api_rw;
