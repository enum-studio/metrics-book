ALTER TABLE "user" ADD COLUMN "theme_chosen" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- Preserve explicit choices made before the project could set a default.
UPDATE "user" SET "theme_chosen" = true WHERE "theme" <> 'system';
--> statement-breakpoint
grant insert(theme_chosen), update(theme_chosen) on public."user" to api_rw;
