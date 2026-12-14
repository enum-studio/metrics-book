-- Reverses 0135: a threshold alert has one bound again. A rule that carries a second
-- bound has no older form, so this stops while one exists; remove or edit it first.
do $$
begin
  if exists (select from public.personal_alert_rule where jsonb_exists(condition,'at_most') or jsonb_exists(condition,'at_least'))
    or exists (select from public.team_alert_rule where jsonb_exists(condition,'at_most') or jsonb_exists(condition,'at_least')) then
    raise exception 'an alert still has a range (at_most or at_least); remove or change it first' using errcode='23514';
  end if;
end $$;
--> statement-breakpoint
ALTER TABLE public.personal_alert_rule DROP CONSTRAINT personal_alert_rule_condition;
--> statement-breakpoint
ALTER TABLE public.personal_alert_rule ADD CONSTRAINT personal_alert_rule_condition CHECK (octet_length("personal_alert_rule"."condition"::text)<=256 and (
      (jsonb_typeof("personal_alert_rule"."condition"->'above')='number' and "personal_alert_rule"."condition"=jsonb_build_object('above',"personal_alert_rule"."condition"->'above')) or
      (jsonb_typeof("personal_alert_rule"."condition"->'below')='number' and "personal_alert_rule"."condition"=jsonb_build_object('below',"personal_alert_rule"."condition"->'below')) or
      (jsonb_typeof("personal_alert_rule"."condition"->'change')='string' and "personal_alert_rule"."condition"->>'change' ~ '^[+±-][0-9]+([.][0-9]+)?%$' and
      "personal_alert_rule"."condition"->>'against' in ('prior_period','prior_year') and
      "personal_alert_rule"."condition"=jsonb_build_object('change',"personal_alert_rule"."condition"->'change','against',"personal_alert_rule"."condition"->'against'))
    ) is true) NOT VALID;
--> statement-breakpoint
ALTER TABLE public.personal_alert_rule VALIDATE CONSTRAINT personal_alert_rule_condition;
--> statement-breakpoint
ALTER TABLE public.team_alert_rule DROP CONSTRAINT team_alert_rule_condition;
--> statement-breakpoint
ALTER TABLE public.team_alert_rule ADD CONSTRAINT team_alert_rule_condition CHECK (octet_length("team_alert_rule"."condition"::text)<=256 and (
      (jsonb_typeof("team_alert_rule"."condition"->'above')='number' and "team_alert_rule"."condition"=jsonb_build_object('above',"team_alert_rule"."condition"->'above')) or
      (jsonb_typeof("team_alert_rule"."condition"->'below')='number' and "team_alert_rule"."condition"=jsonb_build_object('below',"team_alert_rule"."condition"->'below')) or
      (jsonb_typeof("team_alert_rule"."condition"->'change')='string' and "team_alert_rule"."condition"->>'change' ~ '^[+±-][0-9]+([.][0-9]+)?%$' and
      "team_alert_rule"."condition"->>'against' in ('prior_period','prior_year') and
      "team_alert_rule"."condition"=jsonb_build_object('change',"team_alert_rule"."condition"->'change','against',"team_alert_rule"."condition"->'against'))
    ) is true) NOT VALID;
--> statement-breakpoint
ALTER TABLE public.team_alert_rule VALIDATE CONSTRAINT team_alert_rule_condition;
