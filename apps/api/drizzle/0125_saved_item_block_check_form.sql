-- 0122 wrote the page-path length as `char_length(x) between 1 and 512`
-- followed by more `and` terms. Postgres keeps that BETWEEN as a nested AND,
-- prints it with extra parentheses in a dump, and reads the dump back as one
-- flat AND. A restored database then printed saved_item_block_check
-- differently from one built by the migrations, and restore's schema
-- comparison refused every real restore. Two comparisons written out, in the
-- form Postgres prints, are a fixed point: the same constraint, the same
-- meaning, and a dump that reads back as itself. The rows already satisfy it.
ALTER TABLE "saved_item" DROP CONSTRAINT "saved_item_block_check";--> statement-breakpoint
ALTER TABLE "saved_item" ADD CONSTRAINT "saved_item_block_check" CHECK (("saved_item"."kind" = 'block') = ("saved_item"."page_path" is not null and "saved_item"."block_place" is not null and "saved_item"."block_key" is not null)
        and ("saved_item"."kind" = 'block' or "saved_item"."filters" is null)
        and ("saved_item"."page_path" is null or (char_length("saved_item"."page_path") >= 1 and char_length("saved_item"."page_path") <= 512 and "saved_item"."page_path" !~ '[[:cntrl:]\\]' and ('/'||"saved_item"."page_path"||'/') !~ '/([.]{1,2})?/'))
        and ("saved_item"."block_place" is null or "saved_item"."block_place" ~ '^[0-9]{1,4}[.][0-9]{1,4}$')
        and ("saved_item"."block_key" is null or "saved_item"."block_key" ~ '^[0-9a-f]{64}$')
        and ("saved_item"."filters" is null or (jsonb_typeof("saved_item"."filters") = 'object' and octet_length("saved_item"."filters"::text) <= 8192)));
