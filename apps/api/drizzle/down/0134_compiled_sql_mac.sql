-- Reverses 0134: compiled SQL is checked against anfra's on every run again.
ALTER TABLE public.compiled_sql DROP CONSTRAINT compiled_sql_run_check;
--> statement-breakpoint
ALTER TABLE public.compiled_sql DROP COLUMN mac, DROP COLUMN columns, DROP COLUMN data_source;
--> statement-breakpoint
REVOKE UPDATE (utc_day) ON TABLE public.compiled_sql FROM api_rw;
