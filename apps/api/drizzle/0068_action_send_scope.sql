ALTER TABLE "action_send" ADD COLUMN "action_entity" text;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "key_dimension" text;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "required_datasets" text[];--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_scope_check" CHECK (("action_send"."action_entity" is null and "action_send"."key_dimension" is null and "action_send"."required_datasets" is null) or ("action_send"."action_entity" is not null and length("action_send"."action_entity") > 0 and ("action_send"."key_dimension" is null or length("action_send"."key_dimension") > 0) and "action_send"."required_datasets" is not null and cardinality("action_send"."required_datasets") > 0 and array_position("action_send"."required_datasets", null) is null and array_position("action_send"."required_datasets", '') is null));
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text) FROM api_rw;
--> statement-breakpoint
CREATE FUNCTION public.action_send_enqueue(action_name text,connection_name text,operation_name text,
  entity text,checked_fields jsonb,caller_kind text,caller_id text,caller_roles text[],caller_via text,
  caller_client text,caller_session text,request uuid,dataset_name text,declared_fields jsonb,declared_operation_digest text,
  declared_entity text,declared_key text,declared_datasets text[]) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE send uuid;
BEGIN
  IF declared_entity IS NULL OR (dataset_name=ANY(declared_datasets)) IS DISTINCT FROM true THEN
    RAISE check_violation USING CONSTRAINT='action_send_scope_check';
  END IF;
  send=public.action_send_enqueue(action_name,connection_name,operation_name,entity,checked_fields,caller_kind,caller_id,
    caller_roles,caller_via,caller_client,caller_session,request,dataset_name,declared_fields,declared_operation_digest);
  UPDATE public.action_send SET action_entity=declared_entity,key_dimension=declared_key,required_datasets=declared_datasets WHERE id=send;
  RETURN send;
END $$;
REVOKE ALL ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[]) FROM public;
GRANT EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[]) TO api_rw;
--> statement-breakpoint
CREATE FUNCTION public.action_send_scope(send uuid,caller_id text,caller_kind text,caller_is_admin boolean)
RETURNS TABLE(action text,connection text,operation text,operation_digest text,action_entity text,entity_key text,key_dimension text,required_datasets text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.action,s.connection,s.operation,s.operation_digest,s.action_entity,s.entity_key,s.key_dimension,s.required_datasets
    FROM public.action_send s
    WHERE s.id=send AND s.action_entity IS NOT NULL
      AND ((s.requested_by=caller_id AND s.requested_by_kind=caller_kind) OR caller_is_admin)
$$;
REVOKE ALL ON FUNCTION public.action_send_scope(uuid,text,text,boolean) FROM public;
GRANT EXECUTE ON FUNCTION public.action_send_scope(uuid,text,text,boolean) TO api_rw;
