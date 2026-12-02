ALTER TABLE "team_home_item" DROP CONSTRAINT "team_home_item_kind_check";--> statement-breakpoint
ALTER TABLE "team_home_item" DROP CONSTRAINT "team_home_item_target_check";--> statement-breakpoint
ALTER TABLE "team_home_item" ADD CONSTRAINT "team_home_item_kind_check" CHECK ("team_home_item"."kind" in ('area','metric','report','page'));--> statement-breakpoint
ALTER TABLE "team_home_item" ADD CONSTRAINT "team_home_item_target_check" CHECK (length("team_home_item"."target_name") >= 1 and length("team_home_item"."target_name") <= 1024 and case "team_home_item"."kind"
    when 'area' then "team_home_item"."target_name" ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)*$'
    when 'metric' then length("team_home_item"."target_name") <= 200 and "team_home_item"."target_name" ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then "team_home_item"."target_name" !~ '[\\\x01-\x1f\x7f-\u009f]' and "team_home_item"."target_name" !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then "team_home_item"."target_name" like '%.html' and strpos("team_home_item"."target_name", '..') = 0 and "team_home_item"."target_name" !~ '[\\\x01-\x1f\x7f-\u009f]' and "team_home_item"."target_name" !~ '(^|/)[.]?(/|$)'
    else false end);