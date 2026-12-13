-- Reverses 0131: browser reads count in the query bucket again.
DELETE FROM public.query_rate WHERE bucket = 'browser_read';
--> statement-breakpoint
ALTER TABLE public.query_rate DROP CONSTRAINT query_rate_bucket_check;
--> statement-breakpoint
ALTER TABLE public.query_rate ADD CONSTRAINT query_rate_bucket_check CHECK (bucket in ('query','ops_request','question','question_answer','question_verify','recent_visit'));
