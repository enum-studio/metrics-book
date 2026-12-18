-- Reverses 0144: alert messages go, with every event and its stored state.
drop function public.alert_message_finish(uuid,text,jsonb);
--> statement-breakpoint
drop function public.alert_message_release(uuid);
--> statement-breakpoint
drop function public.alert_message_take();
--> statement-breakpoint
drop function public.alert_message_approve(uuid,text,jsonb);
--> statement-breakpoint
drop function public.alert_message_withdraw(uuid,text,text,date);
--> statement-breakpoint
drop function public.alert_message_queue(uuid,text,text,date,uuid[],jsonb,text[],text);
--> statement-breakpoint
drop table public.alert_message_event;
--> statement-breakpoint
drop table public.alert_message;
