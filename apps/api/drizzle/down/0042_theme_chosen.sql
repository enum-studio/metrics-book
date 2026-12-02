-- Roll the code back before running this down migration.
ALTER TABLE "user" DROP COLUMN "theme_chosen";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1795510000000;
