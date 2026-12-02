ALTER TABLE "query_result" DROP CONSTRAINT "query_result_retention_check";--> statement-breakpoint
UPDATE query_result SET expires_at = created_at + interval '1 hour' WHERE principal_kind = 'anonymous';--> statement-breakpoint
ALTER TABLE "query_result" ADD CONSTRAINT "query_result_retention_check" CHECK ("query_result"."expires_at" = "query_result"."created_at" + case when "query_result"."principal_kind" = 'anonymous' then interval '1 hour' else interval '24 hours' end);
--> statement-breakpoint
CREATE FUNCTION prune_anonymous_history() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE deleted integer;
BEGIN
  DELETE FROM public.query_execution execution
  WHERE execution.at < now() - interval '24 hours'
    AND EXISTS (SELECT 1 FROM public.audit_event audit
      WHERE audit.request_id = execution.request_id AND audit.principal_kind = 'anonymous')
    AND NOT EXISTS (SELECT 1 FROM public.audit_event audit
      WHERE audit.request_id = execution.request_id AND audit.principal_kind <> 'anonymous');
  DELETE FROM public.audit_event audit WHERE principal_kind = 'anonymous' AND at < now() - interval '24 hours'
    AND NOT EXISTS (SELECT 1 FROM public.query_execution execution
      WHERE execution.request_id = audit.request_id AND execution.at >= now() - interval '24 hours');
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION prune_anonymous_history() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION prune_anonymous_history() TO jobs_rw;
--> statement-breakpoint
-- Reuse result and TOAST pages promptly; request semantics do not change.
ALTER TABLE query_result SET (autovacuum_vacuum_threshold = 0, autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_cost_delay = 0, toast.autovacuum_vacuum_threshold = 0, toast.autovacuum_vacuum_scale_factor = 0, toast.autovacuum_vacuum_cost_delay = 0);
--> statement-breakpoint
ALTER TABLE query_result_row SET (autovacuum_vacuum_threshold = 0, autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_cost_delay = 0, toast.autovacuum_vacuum_threshold = 0, toast.autovacuum_vacuum_scale_factor = 0, toast.autovacuum_vacuum_cost_delay = 0);
