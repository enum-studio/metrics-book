-- Reverses 0162. What waits is lost with its table: after going up again an app sets its
-- open work once more, as its own server knows it.
DROP FUNCTION public.app_work_waiting(text,jsonb);
--> statement-breakpoint
DROP FUNCTION public.app_work_end(text,text,text);
--> statement-breakpoint
DROP FUNCTION public.app_work_set(text,text,text,text[],text,jsonb,text,text,text,date,integer);
--> statement-breakpoint
DROP TABLE public.app_work;
