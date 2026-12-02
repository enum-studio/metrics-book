-- Reverses 0106: no quality score is kept.
REVOKE SELECT (metric_key) ON public.metric_owner FROM jobs_rw;
--> statement-breakpoint
DROP TABLE public.quality_score_day;
--> statement-breakpoint
DROP TABLE public.quality_project_day;
--> statement-breakpoint
DROP TABLE public.quality_score;
