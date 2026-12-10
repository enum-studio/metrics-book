-- Reverses 0121: block items go, and saved items lose their order and names.
REVOKE INSERT (position, name, page_path, block_place, block_key, filters), UPDATE (position, name) ON public.saved_item FROM api_rw;
--> statement-breakpoint
DELETE FROM public.saved_item WHERE kind = 'block';
--> statement-breakpoint
ALTER TABLE public.saved_item DROP CONSTRAINT saved_item_block_check;
--> statement-breakpoint
ALTER TABLE public.saved_item DROP CONSTRAINT saved_item_name_check;
--> statement-breakpoint
ALTER TABLE public.saved_item DROP CONSTRAINT saved_item_position_check;
--> statement-breakpoint
ALTER TABLE public.saved_item DROP CONSTRAINT saved_item_kind_check;
--> statement-breakpoint
ALTER TABLE public.saved_item DROP CONSTRAINT saved_item_target_check;
--> statement-breakpoint
ALTER TABLE public.saved_item DROP COLUMN filters, DROP COLUMN block_key, DROP COLUMN block_place, DROP COLUMN page_path, DROP COLUMN name, DROP COLUMN position;
--> statement-breakpoint
ALTER TABLE public.saved_item ADD CONSTRAINT saved_item_kind_check CHECK (kind in ('metric','page','report','dataset','model','term','source'));
--> statement-breakpoint
ALTER TABLE public.saved_item ADD CONSTRAINT saved_item_target_check CHECK (char_length("saved_item"."target") >= 1 and char_length("saved_item"."target") <= 1024 and "saved_item"."target" !~ '[[:cntrl:]\\]' and case "saved_item"."kind"
    when 'metric' then char_length("saved_item"."target") <= 200 and "saved_item"."target" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "saved_item"."target" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "saved_item"."target" like '%.html' and strpos("saved_item"."target", '..') = 0 and "saved_item"."target" !~ '(^|/)[.]?(/|$)'
    when 'dataset' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then "saved_item"."target" ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then "saved_item"."target" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end);
