-- Reverses 0163. The earlier api reads the effect from the record of the calls alone.
DROP FUNCTION public.action_send_list(text,text,boolean,timestamptz,uuid,integer);
--> statement-breakpoint
DROP FUNCTION public.action_send_keep_effect(uuid,text);
--> statement-breakpoint
DROP FUNCTION public.action_send_ended(timestamptz,uuid);
--> statement-breakpoint
DROP INDEX public.action_send_effect_idx;
--> statement-breakpoint
DROP INDEX public.action_send_requester_idx;
--> statement-breakpoint
DROP INDEX public.action_send_requested_idx;
--> statement-breakpoint
ALTER TABLE public.action_send DROP CONSTRAINT action_send_effect_check;
--> statement-breakpoint
ALTER TABLE public.action_send DROP COLUMN effect;
