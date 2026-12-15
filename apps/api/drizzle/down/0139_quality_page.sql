-- Reverses 0139: pages have no quality score. Their rows and their share of each day's
-- type scores have no older form, so they go; every other row stays. The project's own
-- score of those days keeps what it counted.
DELETE FROM public.quality_score WHERE resource_kind = 'page';
--> statement-breakpoint
DELETE FROM public.quality_score_day WHERE resource_kind = 'page';
--> statement-breakpoint
UPDATE public.quality_project_day SET type_scores = type_scores - 'page' WHERE jsonb_exists(type_scores, 'page');
--> statement-breakpoint
ALTER TABLE public.quality_project_day DROP CONSTRAINT quality_project_day_type_scores_check;
--> statement-breakpoint
ALTER TABLE public.quality_project_day ADD CONSTRAINT quality_project_day_type_scores_check CHECK (jsonb_typeof("quality_project_day"."type_scores") = 'object' and ("quality_project_day"."type_scores" - array['metric', 'model', 'dataset', 'source']) = '{}'::jsonb and jsonb_path_exists("quality_project_day"."type_scores", '$.*?(((((((((((((((((@.type() != "object" || !(exists (@."score"))) || @."score".type() != "number") || @."score" < 0) || @."score" > 100) || !(exists (@."documentation_score"))) || @."documentation_score".type() != "number") || @."documentation_score" < 0) || @."documentation_score" > 100) || !(exists (@."count"))) || @."count".type() != "number") || @."count" < 0) || @."count".floor() != @."count") || !(exists (@."poor"))) || @."poor".type() != "number") || @."poor" < 0) || @."poor".floor() != @."poor") || @."poor" > @."count")'::jsonpath, '{}', true) is false);
--> statement-breakpoint
ALTER TABLE public.quality_score DROP CONSTRAINT quality_score_resource_kind_check;
--> statement-breakpoint
ALTER TABLE public.quality_score ADD CONSTRAINT quality_score_resource_kind_check CHECK ("quality_score"."resource_kind" in ('metric', 'dataset', 'model', 'source'));
--> statement-breakpoint
ALTER TABLE public.quality_score DROP CONSTRAINT quality_score_resource_key_check;
--> statement-breakpoint
ALTER TABLE public.quality_score ADD CONSTRAINT quality_score_resource_key_check CHECK (char_length("quality_score"."resource_key") >= 1 and char_length("quality_score"."resource_key") <= 300 and "quality_score"."resource_key" !~ '[[:space:][:cntrl:]/]');
--> statement-breakpoint
ALTER TABLE public.quality_score_day DROP CONSTRAINT quality_score_day_resource_kind_check;
--> statement-breakpoint
ALTER TABLE public.quality_score_day ADD CONSTRAINT quality_score_day_resource_kind_check CHECK ("quality_score_day"."resource_kind" in ('metric', 'dataset', 'model', 'source'));
--> statement-breakpoint
ALTER TABLE public.quality_score_day DROP CONSTRAINT quality_score_day_resource_key_check;
--> statement-breakpoint
ALTER TABLE public.quality_score_day ADD CONSTRAINT quality_score_day_resource_key_check CHECK (char_length("quality_score_day"."resource_key") >= 1 and char_length("quality_score_day"."resource_key") <= 300 and "quality_score_day"."resource_key" !~ '[[:space:][:cntrl:]/]');
