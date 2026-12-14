-- A threshold alert may carry a second, inclusive bound: above with at_most, below with at_least.
-- The two tables hold one row for each alert a person or team set, so the old check is
-- dropped and the new one added in this transaction; no write can slip between them.
ALTER TABLE "personal_alert_rule" DROP CONSTRAINT "personal_alert_rule_condition";--> statement-breakpoint
ALTER TABLE "team_alert_rule" DROP CONSTRAINT "team_alert_rule_condition";--> statement-breakpoint
ALTER TABLE "personal_alert_rule" ADD CONSTRAINT "personal_alert_rule_condition" CHECK (octet_length("personal_alert_rule"."condition"::text)<=256 and (
      (
      jsonb_typeof("personal_alert_rule"."condition"->'above')='number' and (
        "personal_alert_rule"."condition"=jsonb_build_object('above',"personal_alert_rule"."condition"->'above') or
        case when jsonb_typeof("personal_alert_rule"."condition"->'at_most')='number' then
          "personal_alert_rule"."condition"=jsonb_build_object('above',"personal_alert_rule"."condition"->'above','at_most',"personal_alert_rule"."condition"->'at_most') and
          ("personal_alert_rule"."condition"->>'at_most')::numeric > ("personal_alert_rule"."condition"->>'above')::numeric
        else false end)) or
      (
      jsonb_typeof("personal_alert_rule"."condition"->'below')='number' and (
        "personal_alert_rule"."condition"=jsonb_build_object('below',"personal_alert_rule"."condition"->'below') or
        case when jsonb_typeof("personal_alert_rule"."condition"->'at_least')='number' then
          "personal_alert_rule"."condition"=jsonb_build_object('below',"personal_alert_rule"."condition"->'below','at_least',"personal_alert_rule"."condition"->'at_least') and
          ("personal_alert_rule"."condition"->>'at_least')::numeric < ("personal_alert_rule"."condition"->>'below')::numeric
        else false end)) or
      (jsonb_typeof("personal_alert_rule"."condition"->'change')='string' and "personal_alert_rule"."condition"->>'change' ~ '^[+±-][0-9]+([.][0-9]+)?%$' and
      "personal_alert_rule"."condition"->>'against' in ('prior_period','prior_year') and
      "personal_alert_rule"."condition"=jsonb_build_object('change',"personal_alert_rule"."condition"->'change','against',"personal_alert_rule"."condition"->'against'))
    ) is true);--> statement-breakpoint
ALTER TABLE "team_alert_rule" ADD CONSTRAINT "team_alert_rule_condition" CHECK (octet_length("team_alert_rule"."condition"::text)<=256 and (
      (
      jsonb_typeof("team_alert_rule"."condition"->'above')='number' and (
        "team_alert_rule"."condition"=jsonb_build_object('above',"team_alert_rule"."condition"->'above') or
        case when jsonb_typeof("team_alert_rule"."condition"->'at_most')='number' then
          "team_alert_rule"."condition"=jsonb_build_object('above',"team_alert_rule"."condition"->'above','at_most',"team_alert_rule"."condition"->'at_most') and
          ("team_alert_rule"."condition"->>'at_most')::numeric > ("team_alert_rule"."condition"->>'above')::numeric
        else false end)) or
      (
      jsonb_typeof("team_alert_rule"."condition"->'below')='number' and (
        "team_alert_rule"."condition"=jsonb_build_object('below',"team_alert_rule"."condition"->'below') or
        case when jsonb_typeof("team_alert_rule"."condition"->'at_least')='number' then
          "team_alert_rule"."condition"=jsonb_build_object('below',"team_alert_rule"."condition"->'below','at_least',"team_alert_rule"."condition"->'at_least') and
          ("team_alert_rule"."condition"->>'at_least')::numeric < ("team_alert_rule"."condition"->>'below')::numeric
        else false end)) or
      (jsonb_typeof("team_alert_rule"."condition"->'change')='string' and "team_alert_rule"."condition"->>'change' ~ '^[+±-][0-9]+([.][0-9]+)?%$' and
      "team_alert_rule"."condition"->>'against' in ('prior_period','prior_year') and
      "team_alert_rule"."condition"=jsonb_build_object('change',"team_alert_rule"."condition"->'change','against',"team_alert_rule"."condition"->'against'))
    ) is true);
