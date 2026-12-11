ALTER TABLE "query_result" DROP CONSTRAINT "query_result_retention_check";--> statement-breakpoint
ALTER TABLE "query_result" ADD COLUMN "publication_xid" "xid8";--> statement-breakpoint
CREATE INDEX "query_result_pending_idx" ON "query_result" USING btree ("created_at") WHERE "query_result"."publication_xid" is not null;--> statement-breakpoint
ALTER TABLE "query_result" ADD CONSTRAINT "query_result_retention_check" CHECK (("query_result"."publication_xid" is null and "query_result"."expires_at" = "query_result"."created_at" + case when "query_result"."principal_kind" = 'anonymous' then interval '1 hour' else interval '24 hours' end) or ("query_result"."publication_xid" is not null and "query_result"."principal_kind" <> 'anonymous' and "query_result"."expires_at" = '-infinity'::timestamp with time zone));--> statement-breakpoint
GRANT INSERT (publication_xid) ON public.query_result TO api_rw;
--> statement-breakpoint
-- Only the transaction that owns these uncommitted rows may publish them.
CREATE FUNCTION public.publish_query_result(result_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.query_result SET publication_xid = NULL, expires_at = created_at + interval '24 hours'
  WHERE id = result_id AND publication_xid = pg_current_xact_id()
    AND created_at > clock_timestamp() - interval '20 seconds';
  RETURN FOUND;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.publish_query_result(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.publish_query_result(uuid) TO api_rw;

--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.expire_query_results() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE deleted integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'));
  DELETE FROM public.query_result_link WHERE expires_at <= now();
  DELETE FROM public.query_result
  WHERE (publication_xid IS NULL AND expires_at <= now())
     OR (publication_xid IS NOT NULL AND created_at <= now() - interval '15 minutes');
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END;
$$;
--> statement-breakpoint
-- Supersede an overdue receipt only before its writer begins publishing.
-- No waiter can call a committed result failed while its transaction finishes.
CREATE FUNCTION public.interrupt_overdue_query_result(result_id uuid, owner_kind text, owner_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.query_result SET publication_xid = pg_current_xact_id()
  WHERE id IN (SELECT id FROM public.query_result
      WHERE id = result_id AND principal_kind = owner_kind AND principal_id = owner_id
        AND publication_xid IS NOT NULL AND created_at <= clock_timestamp() - interval '20 seconds'
      FOR NO KEY UPDATE SKIP LOCKED);
  RETURN FOUND;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.interrupt_overdue_query_result(uuid,text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.interrupt_overdue_query_result(uuid,text,text) TO api_rw;
