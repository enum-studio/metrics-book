-- Roll the code back first. Skipped duplicate evidence remains closed.
DROP INDEX public.job_request_pending_chain_uidx;
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1794635366677;
