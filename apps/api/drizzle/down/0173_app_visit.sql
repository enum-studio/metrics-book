-- Reverses 0173. The older api writes one audit row for each token and knows no visit. The
-- audit rows stay.
DROP FUNCTION public.app_visit_record(text,text[],text,text,uuid,text,uuid,text,text[]);
--> statement-breakpoint
DROP FUNCTION public.app_visit_prune();
--> statement-breakpoint
DROP TABLE public.app_visit;
