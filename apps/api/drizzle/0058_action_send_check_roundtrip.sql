-- Keep the same constraints while using their canonical generated spelling.
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_body_check";
--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_requester_check";
--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_operation_digest_check";
--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_digest_check";
--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_body_check" CHECK (length("action_send"."entity_key") >= 1 and length("action_send"."entity_key") <= 1024 and jsonb_typeof("action_send"."fields") = 'object' and octet_length(jsonb_build_object('action', "action_send"."action", 'entity_key', "action_send"."entity_key", 'fields', "action_send"."fields")::text) <= 32768);
--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_requester_check" CHECK (length("action_send"."requested_by") >= 1 and length("action_send"."requested_by") <= 256 and "action_send"."requested_by_kind" in ('person','service_account'));
--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_operation_digest_check" CHECK ("action_send"."operation_digest" ~ '^[a-f0-9]{64}$');
--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_digest_check" CHECK ("action_send"."body_digest" = encode(sha256(convert_to(jsonb_build_object('action', "action_send"."action", 'entity_key', "action_send"."entity_key", 'fields', "action_send"."fields")::text, 'UTF8')), 'hex'));
