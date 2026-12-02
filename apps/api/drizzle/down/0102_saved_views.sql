-- Reverses 0102: no person keeps saved views of a page.
DROP TRIGGER saved_view_guard ON public.saved_view;
--> statement-breakpoint
DROP FUNCTION public.saved_view_guard();
--> statement-breakpoint
DROP TABLE public.saved_view;
