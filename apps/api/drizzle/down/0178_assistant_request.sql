-- Reverses 0177. What waits for a person goes, and so does what they answered. A send they
-- approved for an assistant that has not left ends here: the older api would release it
-- without asking about the assistant again.
lock table public.action_send in access exclusive mode;
--> statement-breakpoint
update public.action_send set status='failed',finished_at=clock_timestamp(),
    reason=case when status='sending' or wrote then 'sender_failed' else 'access_changed' end
  where asked_via is not null and status in ('waiting','pending','sending');
--> statement-breakpoint
DROP TRIGGER assistant_request_gone ON public.oauth_revocation;
--> statement-breakpoint
DROP TRIGGER assistant_request_gone ON public.oauth_consent;
--> statement-breakpoint
DROP FUNCTION public.assistant_request_gone();
--> statement-breakpoint
DROP FUNCTION public.assistant_request_answer(uuid,text,boolean,uuid,uuid,text[]);
--> statement-breakpoint
DROP FUNCTION public.assistant_request_ask(text,text,text,text,text,text,jsonb,jsonb,uuid,uuid,interval,integer);
--> statement-breakpoint
DROP FUNCTION public.assistant_request_expire(text,integer);
--> statement-breakpoint
DROP TABLE public.assistant_request;
--> statement-breakpoint
ALTER TABLE public.action_send DROP COLUMN asked_via;
