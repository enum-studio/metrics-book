ALTER TABLE "service_account_key" ADD COLUMN "last_used_at" timestamp with time zone;
--> statement-breakpoint
GRANT UPDATE (last_used_at) ON service_account_key TO api_rw;
--> statement-breakpoint
CREATE FUNCTION public.anonymize_refused_sign_ins() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE changed integer;
BEGIN
  UPDATE public.audit_event AS event
    SET principal_id = 'sha256:' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
    WHERE event.principal_kind = 'person' AND event.action = 'sign_in' AND event.decision = 'deny'
      AND event.at < now() - interval '90 days'
      AND event.principal_id !~ '^sha256:[0-9a-f]{64}$'
      AND NOT EXISTS (SELECT 1 FROM public."user" AS person WHERE person.email = event.principal_id);
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.anonymize_refused_sign_ins() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.anonymize_refused_sign_ins() TO jobs_rw;
