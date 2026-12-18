ALTER TABLE "audit_event" DROP CONSTRAINT "audit_event_principal_kind_check";--> statement-breakpoint
-- Not validated: the list only grew, so every old row holds it already, and
-- the log is not read while it is locked.
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_principal_kind_check" CHECK ("audit_event"."principal_kind" in ('person', 'service_account', 'anonymous', 'system', 'channel')) NOT VALID;