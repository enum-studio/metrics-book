ALTER TABLE "personal_alert_rule" DROP CONSTRAINT "personal_alert_rule_label";--> statement-breakpoint
ALTER TABLE "personal_alert_rule" ADD CONSTRAINT "personal_alert_rule_label" CHECK (char_length("personal_alert_rule"."label") between 1 and 120 and btrim("personal_alert_rule"."label")="personal_alert_rule"."label" and "personal_alert_rule"."label" !~ '[[:cntrl:]]');
