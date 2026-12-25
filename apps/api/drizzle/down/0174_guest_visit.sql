-- Reverses 0174. The older api lets no guest into an app. The audit rows stay until
-- prune_anonymous_history deletes them, a day after they were written.
DROP FUNCTION public.app_visit_record_guest(uuid,text[],uuid,text,uuid,text[]);
--> statement-breakpoint
DROP INDEX public.audit_event_guest_visit_uidx;
