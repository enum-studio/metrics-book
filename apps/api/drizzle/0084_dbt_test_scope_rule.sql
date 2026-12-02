ALTER TABLE "catalog_dbt_test" ADD COLUMN "effective_column" text;--> statement-breakpoint
ALTER TABLE "catalog_dbt_test" ADD COLUMN "scope_rule" integer;--> statement-breakpoint
-- Every scope stored so far was written under the unversioned rule, now rule 1,
-- which the api no longer accepts.
UPDATE "catalog_dbt_test" SET "scope_rule" = 1 WHERE "datasets" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "catalog_dbt_test" ADD CONSTRAINT "catalog_dbt_test_scope_rule_check" CHECK (("catalog_dbt_test"."datasets" is null) = ("catalog_dbt_test"."scope_rule" is null) and ("catalog_dbt_test"."effective_column" is null or "catalog_dbt_test"."datasets" is not null) and ("catalog_dbt_test"."scope_rule" is null or "catalog_dbt_test"."scope_rule" >= 1));