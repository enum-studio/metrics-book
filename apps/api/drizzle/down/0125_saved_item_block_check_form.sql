-- Reverses 0125: the constraint goes back to 0122's BETWEEN form.
ALTER TABLE public.saved_item DROP CONSTRAINT saved_item_block_check;
--> statement-breakpoint
ALTER TABLE public.saved_item ADD CONSTRAINT saved_item_block_check CHECK (("saved_item"."kind" = 'block') = ("saved_item"."page_path" is not null and "saved_item"."block_place" is not null and "saved_item"."block_key" is not null)
        and ("saved_item"."kind" = 'block' or "saved_item"."filters" is null)
        and ("saved_item"."page_path" is null or (char_length("saved_item"."page_path") between 1 and 512 and "saved_item"."page_path" !~ '[[:cntrl:]\\]' and ('/'||"saved_item"."page_path"||'/') !~ '/([.]{1,2})?/'))
        and ("saved_item"."block_place" is null or "saved_item"."block_place" ~ '^[0-9]{1,4}[.][0-9]{1,4}$')
        and ("saved_item"."block_key" is null or "saved_item"."block_key" ~ '^[0-9a-f]{64}$')
        and ("saved_item"."filters" is null or (jsonb_typeof("saved_item"."filters") = 'object' and octet_length("saved_item"."filters"::text) <= 8192)));
