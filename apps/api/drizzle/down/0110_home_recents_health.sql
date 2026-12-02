-- Reverses 0110: no recent visits and no home preferences.
DROP TABLE public.recent_visit;
--> statement-breakpoint
DROP FUNCTION public.recent_visit_trim();
--> statement-breakpoint
DROP TABLE public.home_preference;
--> statement-breakpoint
DELETE FROM public.query_rate WHERE bucket = 'recent_visit';
--> statement-breakpoint
ALTER TABLE public.query_rate DROP CONSTRAINT query_rate_bucket_check;
--> statement-breakpoint
ALTER TABLE public.query_rate ADD CONSTRAINT query_rate_bucket_check CHECK (bucket in ('query','ops_request','question','question_answer','question_verify'));
