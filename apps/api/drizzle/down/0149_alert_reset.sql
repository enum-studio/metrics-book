-- Reverses 0149: no alert starts over. What earlier resets deleted stays deleted.
drop function public.alert_rule_reset(text,text,text,text,uuid,text,uuid,uuid,date);
--> statement-breakpoint
ALTER TABLE "personal_alert_rule" DROP COLUMN "reset_at";
--> statement-breakpoint
ALTER TABLE "team_alert_rule" DROP COLUMN "reset_at";
