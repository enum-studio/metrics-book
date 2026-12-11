DROP FUNCTION public.interrupt_overdue_query_result(uuid,text,text);
CREATE OR REPLACE FUNCTION public.expire_query_results() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE deleted integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'));
  DELETE FROM public.query_result_link WHERE expires_at <= now();
  DELETE FROM public.query_result WHERE expires_at <= now();
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END;
$$;
DROP FUNCTION public.publish_query_result(uuid);
DELETE FROM public.query_result WHERE publication_xid IS NOT NULL;
DROP INDEX public.query_result_pending_idx;
ALTER TABLE public.query_result DROP CONSTRAINT query_result_retention_check;
ALTER TABLE public.query_result DROP COLUMN publication_xid;
ALTER TABLE "query_result" ADD CONSTRAINT "query_result_retention_check" CHECK ("query_result"."expires_at" = "query_result"."created_at" + case when "query_result"."principal_kind" = 'anonymous' then interval '1 hour' else interval '24 hours' end);
