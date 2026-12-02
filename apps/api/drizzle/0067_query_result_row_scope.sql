ALTER TABLE "query_result" ADD COLUMN "row_scope" text;--> statement-breakpoint
ALTER TABLE "query_result" ADD CONSTRAINT "query_result_row_scope_check" CHECK ("query_result"."row_scope" ~ '^[a-f0-9]{64}$');
--> statement-breakpoint
GRANT INSERT ("row_scope") ON TABLE "query_result" TO api_rw;
