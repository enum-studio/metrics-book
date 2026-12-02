ALTER TABLE "audit_event" DROP CONSTRAINT "audit_event_principal_kind_check";--> statement-breakpoint
ALTER TABLE "query_result" DROP CONSTRAINT "query_result_principal_check";--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_principal_kind_check" CHECK ("audit_event"."principal_kind" in ('person', 'service_account', 'anonymous'));--> statement-breakpoint
ALTER TABLE "query_result" ADD CONSTRAINT "query_result_principal_check" CHECK ("query_result"."principal_kind" in ('person', 'service_account', 'anonymous'));