-- Roll the code back before running this down migration.
ALTER TABLE "user" DROP COLUMN "theme";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1793645925647;
