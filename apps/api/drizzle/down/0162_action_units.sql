-- Reverses 0162. The earlier api does not compare units, so a send that keeps one
-- ends here: it must not leave in another currency than was pressed for.
UPDATE public.action_send SET status='failed',reason='access_changed',finished_at=clock_timestamp()
  WHERE status='pending' AND decided_units IS NOT NULL AND decided_units<>'{}';
--> statement-breakpoint
DROP FUNCTION public.action_send_release_wanted();
--> statement-breakpoint
CREATE FUNCTION public.action_send_release_wanted()
RETURNS TABLE(id uuid,wanted text,action text,connection text,operation text,operation_digest text,
  action_entity text,entity_key text,fields jsonb,requested_by text,requested_by_kind text,
  via text,client_id text,session_id text,request_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.id,s.release_wanted_at::text,s.action,s.connection,s.operation,s.operation_digest,
      s.action_entity,s.entity_key,s.fields,s.requested_by,s.requested_by_kind,
      e.via,e.client_id,e.session_id,e.request_id
    FROM public.action_send s JOIN public.action_send_grant g ON g.send_id=s.id
      JOIN public.audit_event e ON e.id=g.audit_id
    WHERE s.status='pending' AND s.needs_release AND s.release_wanted_at IS NOT NULL
      AND g.expires_at>clock_timestamp()
    ORDER BY s.release_wanted_at,s.requested_at,s.id LIMIT 20
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_release_wanted() FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_release_wanted() TO api_rw;
--> statement-breakpoint
DROP FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean,jsonb);
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean) TO api_rw;
--> statement-breakpoint
ALTER TABLE public.action_send DROP COLUMN decided_units;
