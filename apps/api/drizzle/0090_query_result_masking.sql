ALTER TABLE "query_result" ADD COLUMN "masking" jsonb;--> statement-breakpoint
ALTER TABLE "query_result" ADD CONSTRAINT "query_result_masking_check" CHECK ("query_result"."masking" is null or (jsonb_typeof("query_result"."masking") = 'object' and jsonb_typeof("query_result"."masking"->'unmasked') = 'array' and jsonb_typeof("query_result"."masking"->'masked') = 'array' and coalesce("query_result"."masking"->>'catalog', '') ~ '^[a-f0-9]{64}$'));--> statement-breakpoint
-- Keeps the masking decision with each stored answer, so a page or CSV read
-- decides the answer's tags again for its reader. INSERT stays column-scoped.
GRANT INSERT ("masking") ON TABLE "query_result" TO api_rw;