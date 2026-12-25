-- Reverses 0176. The older api and sender know no guest's send, so each goes with its
-- grant. Its audit rows stay until prune_anonymous_history deletes them, a day old.
DELETE FROM public.action_send_grant authorized USING public.action_send s
  WHERE s.id=authorized.send_id AND s.requested_by_kind='anonymous';
--> statement-breakpoint
DELETE FROM public.action_send WHERE requested_by_kind='anonymous';
--> statement-breakpoint
DROP FUNCTION public.action_send_enqueue_guest(uuid,text,text[],uuid,timestamptz,uuid,text,text,text,text,text,jsonb,jsonb);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.prune_anonymous_history() RETURNS integer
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
CREATE OR REPLACE FUNCTION public.action_send_held(send uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE asked public.action_send; authorized public.action_send_grant; person jsonb;
BEGIN
  SELECT * INTO asked FROM public.action_send s WHERE s.id=send;
  SELECT * INTO authorized FROM public.action_send_grant g WHERE g.send_id=send;
  IF asked.requested_by_kind='person' THEN
    person=public.access_person(asked.requested_by);
    RETURN EXISTS(SELECT FROM public."user" u WHERE u.id=asked.requested_by AND NOT u.banned)
      AND coalesce((SELECT e.roles FROM public.audit_event e WHERE e.id=authorized.audit_id)
        <@ ARRAY(SELECT jsonb_array_elements_text(person->'roles')),false)
      AND authorized.caller_attributes IS NOT DISTINCT FROM person->'attributes'
      -- One that waited through the upgrade to 0156 does not say when it was asked for.
      AND authorized.asked_at IS NOT NULL
      AND NOT EXISTS(SELECT FROM public.oauth_revocation r JOIN public.audit_event e ON e.id=authorized.audit_id
        WHERE r.user_id=asked.requested_by AND r.revoked_at>=authorized.asked_at-interval '5 seconds'
          AND (r.client_id IS NULL OR (r.client_id=e.client_id AND (r.session_id IS NULL OR r.session_id=e.session_id))));
  ELSIF asked.requested_by_kind='service_account' THEN
    RETURN EXISTS(
      SELECT FROM public.service_account_key k WHERE k.client_id='sa:'||asked.requested_by
        AND k.revoked_at IS NULL AND authorized.caller_key='key_pair:'||k.kid
      UNION ALL
      SELECT FROM public.service_account_api_key k WHERE k.account=asked.requested_by
        AND k.revoked_at IS NULL AND authorized.caller_key='api_key:'||k.id::text);
  END IF;
  RETURN false;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.action_send_enqueue(action_name text,connection_name text,operation_name text,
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
DROP FUNCTION public.action_send_takes_guests(text,text,text,text);
--> statement-breakpoint
ALTER TABLE public.action_send DROP CONSTRAINT action_send_guest_check,DROP CONSTRAINT action_send_requester_check;
--> statement-breakpoint
DROP INDEX public.action_send_guest_idx;
--> statement-breakpoint
ALTER TABLE public.action_send DROP COLUMN guest_address;
--> statement-breakpoint
ALTER TABLE public.action_send ADD CONSTRAINT action_send_requester_check CHECK (length(requested_by) >= 1 and length(requested_by) <= 256 and requested_by_kind in ('person','service_account'));
--> statement-breakpoint
ALTER TABLE public.delivery_configuration DROP CONSTRAINT delivery_configuration_guest_actions;
--> statement-breakpoint
ALTER TABLE public.delivery_configuration DROP COLUMN guest_actions;
