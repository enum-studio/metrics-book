ALTER TABLE "action_send" ADD COLUMN "decided_units" jsonb;
--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_decided_units_check" CHECK ("action_send"."decided_units" is null or jsonb_typeof("action_send"."decided_units") = 'object');
--> statement-breakpoint
-- A number counts what its row says, such as a currency. Every send says what the
-- press was decided with, so none can leave it out.
REVOKE EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean) FROM api_rw;
--> statement-breakpoint
CREATE FUNCTION public.action_send_enqueue(action_name text,connection_name text,operation_name text,
  entity text,checked_fields jsonb,caller_kind text,caller_id text,caller_roles text[],caller_via text,
  caller_client text,caller_session text,request uuid,dataset_name text,declared_fields jsonb,declared_operation_digest text,
  declared_entity text,declared_key text,declared_datasets text[],
  asked timestamptz,attributes jsonb,credential_key text,press uuid,declared_run_seconds integer,
  require_release boolean,units jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE send uuid; repeated boolean;
BEGIN
  -- The lock the enqueue below takes too, so the press is looked for once.
  PERFORM pg_advisory_xact_lock(hashtextextended('action_send:'||caller_kind||':'||caller_id,0));
  repeated=EXISTS(SELECT FROM public.action_send_pressed(caller_kind,caller_id,press,action_name,entity,checked_fields));
  send=public.action_send_enqueue(action_name,connection_name,operation_name,entity,checked_fields,caller_kind,caller_id,
    caller_roles,caller_via,caller_client,caller_session,request,dataset_name,declared_fields,declared_operation_digest,
    declared_entity,declared_key,declared_datasets,asked,attributes,credential_key,press,declared_run_seconds,require_release);
  -- A repeat changes nothing of the first send.
  IF NOT repeated THEN
    UPDATE public.action_send SET decided_units=units WHERE id=send;
  END IF;
  RETURN send;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean,jsonb) TO api_rw;
--> statement-breakpoint
-- With what the press was decided with, so the api can tell a row that changed.
DROP FUNCTION public.action_send_release_wanted();
--> statement-breakpoint
CREATE FUNCTION public.action_send_release_wanted()
RETURNS TABLE(id uuid,wanted text,action text,connection text,operation text,operation_digest text,
  action_entity text,entity_key text,fields jsonb,units jsonb,requested_by text,requested_by_kind text,
  via text,client_id text,session_id text,request_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.id,s.release_wanted_at::text,s.action,s.connection,s.operation,s.operation_digest,
      s.action_entity,s.entity_key,s.fields,s.decided_units,s.requested_by,s.requested_by_kind,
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
