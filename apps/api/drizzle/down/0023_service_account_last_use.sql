-- Roll the code back before running this down migration.
DROP FUNCTION public.anonymize_refused_sign_ins();
ALTER TABLE "service_account_key" DROP COLUMN "last_used_at";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1793645925649;
