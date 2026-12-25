ALTER TABLE "action_send" DROP CONSTRAINT "action_send_requester_check";--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "guest_address" text;--> statement-breakpoint
ALTER TABLE "delivery_configuration" ADD COLUMN "guest_actions" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "action_send_guest_idx" ON "action_send" USING btree ("requested_at") WHERE "action_send"."requested_by_kind" = 'anonymous';--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_guest_check" CHECK (case when "action_send"."requested_by_kind" = 'anonymous' then "action_send"."waits" = 0 and "action_send"."continues" is null and "action_send"."step_names" is null and "action_send"."action_entity" is null and ("action_send"."guest_address" is null or "action_send"."guest_address" ~ '^[a-f0-9]{64}$') else "action_send"."guest_address" is null end);--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_requester_check" CHECK (length("action_send"."requested_by") >= 1 and length("action_send"."requested_by") <= 256 and ("action_send"."requested_by_kind" in ('person','service_account') or ("action_send"."requested_by_kind" = 'anonymous' and "action_send"."requested_by" ~ '^guest:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')));--> statement-breakpoint
ALTER TABLE "delivery_configuration" ADD CONSTRAINT "delivery_configuration_guest_actions" CHECK (array_position("delivery_configuration"."guest_actions",null) is null);
--> statement-breakpoint
-- Whether a guest of an open demo may send this now, by what the api last deployed: the
-- bindings of the actions whose app and permission take guests, and none at all while
-- anonymous access is off. The enqueue and the take both ask here. An api from before
-- guests deploys action_bindings alone, so an entry counts only while it is also the
-- action's entry there: one left behind opens nothing.
CREATE FUNCTION public.action_send_takes_guests(action_name text,connection_name text,operation_name text,declared_operation_digest text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM public.delivery_configuration c
    WHERE concat_ws('/',action_name,connection_name,operation_name,declared_operation_digest)=ANY(c.guest_actions)
      AND concat_ws('/',action_name,connection_name,operation_name,declared_operation_digest)=ANY(c.action_bindings))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_takes_guests(text,text,text,text) FROM public;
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
  -- A guest's send comes in by action_send_enqueue_guest alone, which holds it to the caps.
  IF caller_kind='anonymous' THEN
    RAISE check_violation USING CONSTRAINT='action_send_requester_check';
  END IF;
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
-- The one way in for a guest: an anonymous visitor with an id of their own and no sign-in.
-- A dropped cookie makes a new guest, so what holds is the cap of an address and the caps
-- of all guests. They are counted under one lock, so presses at the same moment pass one
-- by one. The rows are the count: prune_anonymous_history leaves those of the last day.
CREATE FUNCTION public.action_send_enqueue_guest(guest uuid,address text,guest_roles text[],request uuid,asked timestamptz,press uuid,
  action_name text,connection_name text,operation_name text,declared_operation_digest text,
  entity text,checked_fields jsonb,declared_fields jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE caller text='guest:'||guest::text; send uuid; observed timestamptz; held record;
BEGIN
  -- The caps are counted after the lock. A transaction that took its snapshot before
  -- would not see what was queued while it waited.
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'A guest''s send requires read committed isolation' USING ERRCODE='25000';
  END IF;
  IF guest IS NULL OR address IS NULL OR address !~ '^[a-f0-9]{64}$' THEN
    RAISE check_violation USING CONSTRAINT='action_send_guest_check';
  END IF;
  -- The key is an app's own id of a thing, and no text a guest could leave for others.
  IF entity IS NULL OR entity !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$' THEN
    RAISE check_violation USING CONSTRAINT='action_send_guest_key';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('action_send:guests',0));
  IF NOT public.action_send_takes_guests(action_name,connection_name,operation_name,declared_operation_digest) THEN
    RAISE check_violation USING CONSTRAINT='action_send_guest_closed';
  END IF;
  -- A repeat queues nothing. The enqueue below answers with the first send, or refuses
  -- other values under the same press.
  IF NOT EXISTS(SELECT FROM public.action_send_pressed('anonymous',caller,press,action_name,entity,checked_fields)) THEN
    observed=clock_timestamp();
    SELECT count(*) FILTER (WHERE s.requested_by=caller AND s.finished_at IS NULL) AS own_waiting,
        count(*) FILTER (WHERE s.requested_by=caller AND s.requested_at>observed-interval '24 hours') AS own_day,
        count(*) FILTER (WHERE s.guest_address=address AND s.requested_at>observed-interval '1 hour') AS address_hour,
        count(*) FILTER (WHERE s.finished_at IS NULL) AS all_waiting,
        count(*) FILTER (WHERE s.requested_at>observed-interval '24 hours') AS all_day
      INTO held FROM public.action_send s WHERE s.requested_by_kind='anonymous';
    IF held.own_waiting>=1 THEN
      RAISE check_violation USING CONSTRAINT='action_send_guest_waiting';
    ELSIF held.own_day>=5 THEN
      RAISE check_violation USING CONSTRAINT='action_send_guest_day';
    ELSIF held.address_hour>=20 THEN
      RAISE check_violation USING CONSTRAINT='action_send_guest_address';
    ELSIF held.all_waiting>=20 THEN
      RAISE check_violation USING CONSTRAINT='action_send_guests_waiting';
    ELSIF held.all_day>=500 THEN
      RAISE check_violation USING CONSTRAINT='action_send_guests_day';
    END IF;
  END IF;
  -- Past the function above, which takes no guest. It keeps the grant and the audit row.
  send=public.action_send_enqueue(action_name,connection_name,operation_name,entity,checked_fields,'anonymous',caller,
    guest_roles,'api',NULL::text,NULL::text,request,NULL::text,declared_fields,declared_operation_digest,
    NULL::text,NULL::text,ARRAY[]::text[],asked,NULL::jsonb,NULL::text,press,NULL::integer,false);
  UPDATE public.action_send s SET guest_address=address WHERE s.id=send AND s.guest_address IS NULL;
  RETURN send;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_enqueue_guest(uuid,text,text[],uuid,timestamptz,uuid,text,text,text,text,text,jsonb,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_enqueue_guest(uuid,text,text[],uuid,timestamptz,uuid,text,text,text,text,text,jsonb,jsonb) TO api_rw;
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
  ELSIF asked.requested_by_kind='anonymous' THEN
    -- A guest has no role or sign-in that could end. What let them send is the deploy's.
    RETURN public.action_send_takes_guests(asked.action,asked.connection,asked.operation,asked.operation_digest);
  END IF;
  RETURN false;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.prune_anonymous_history() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE deleted integer; ended uuid[];
BEGIN
  DELETE FROM public.query_execution execution
  WHERE execution.at < now() - interval '24 hours'
    AND EXISTS (SELECT 1 FROM public.audit_event audit
      WHERE audit.request_id = execution.request_id AND audit.principal_kind = 'anonymous')
    AND NOT EXISTS (SELECT 1 FROM public.audit_event audit
      WHERE audit.request_id = execution.request_id AND audit.principal_kind <> 'anonymous');
  -- What a guest sent goes with its grant, its result and the digest of the address. One
  -- that has not ended stays, and so does the audit row that its grant points to.
  ended = ARRAY(SELECT send.id FROM public.action_send send
    WHERE send.requested_by_kind = 'anonymous' AND send.status IN ('done', 'failed')
      AND send.requested_at < now() - interval '24 hours' FOR UPDATE);
  DELETE FROM public.action_send_grant authorized WHERE authorized.send_id = ANY(ended);
  DELETE FROM public.action_send send WHERE send.id = ANY(ended);
  DELETE FROM public.audit_event audit WHERE principal_kind = 'anonymous' AND at < now() - interval '24 hours'
    AND NOT EXISTS (SELECT 1 FROM public.query_execution execution
      WHERE execution.request_id = audit.request_id AND execution.at >= now() - interval '24 hours')
    AND NOT EXISTS (SELECT 1 FROM public.action_send_grant authorized WHERE authorized.audit_id = audit.id);
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END;
$$;
