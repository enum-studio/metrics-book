-- Reverses 0160. The earlier api reads no total, so a send that counted in one must not
-- leave under it: the limit it was held to is no longer asked.
-- Every total is lost: after going up again each starts from nothing, so until the longest
-- `within` has passed a person may do their whole limit once more. Where that matters, take
-- the action's roles away until then, or lower the limit in its policy.
update public.action_send set status='failed',reason='access_changed',finished_at=clock_timestamp()
  where status='pending' and id in (select send_id from public.action_total);
--> statement-breakpoint
drop function public.action_total_of_send(uuid,jsonb);
--> statement-breakpoint
drop function public.action_total_drop(uuid[]);
--> statement-breakpoint
drop function public.action_total_settle(uuid[],uuid);
--> statement-breakpoint
drop function public.action_total_reserve(text,text,text,uuid,jsonb);
--> statement-breakpoint
drop function public.action_total_lock(text,text,text,text,boolean);
--> statement-breakpoint
drop function public.action_total_used(text,text,text,text,text,boolean,integer,timestamptz);
--> statement-breakpoint
drop table public.action_total;
