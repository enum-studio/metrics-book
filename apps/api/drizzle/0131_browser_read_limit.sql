-- A signed-in person's page and goals reads in their browser count in their
-- own bucket, so fast navigation is not refused by the query limit
-- (services/rate-limit.ts, BROWSER_READ_RATE_LIMIT).
ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_bucket_check";--> statement-breakpoint
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read'));
