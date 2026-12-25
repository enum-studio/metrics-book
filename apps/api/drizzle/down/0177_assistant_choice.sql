-- Reverses 0176. What people chose goes, and the older api offers no apps:use: a client that
-- still asks for it is refused until it registers again, so the scope is taken from each.
DROP TABLE public.assistant_choice;
--> statement-breakpoint
DROP INDEX public.audit_event_assistant_idx;
--> statement-breakpoint
UPDATE public.oauth_client SET scopes = array_remove(scopes, 'apps:use') WHERE 'apps:use' = ANY (scopes);
