ALTER TABLE "action_send" ADD COLUMN "needs_release" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "release_wanted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "released_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "requested_attributes" jsonb;
--> statement-breakpoint
-- Every send says whether it waits for a release, so none can leave it out.
REVOKE EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer) FROM api_rw;
--> statement-breakpoint
CREATE FUNCTION public.action_send_enqueue(action_name text,connection_name text,operation_name text,
  entity text,checked_fields jsonb,caller_kind text,caller_id text,caller_roles text[],caller_via text,
  caller_client text,caller_session text,request uuid,dataset_name text,declared_fields jsonb,declared_operation_digest text,
  declared_entity text,declared_key text,declared_datasets text[],
  asked timestamptz,attributes jsonb,credential_key text,press uuid,declared_run_seconds integer,
  require_release boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE send uuid; earlier record;
BEGIN
  IF press IS NULL THEN
    RAISE check_violation USING CONSTRAINT='action_send_press_missing';
  END IF;
  -- An action about nothing the warehouse holds names no entity and no dataset.
  IF declared_entity IS NULL THEN
    IF dataset_name IS NOT NULL OR declared_key IS NOT NULL OR cardinality(declared_datasets) IS DISTINCT FROM 0 THEN
      RAISE check_violation USING CONSTRAINT='action_send_scope_check';
    END IF;
  ELSIF (dataset_name=ANY(declared_datasets)) IS DISTINCT FROM true THEN
    RAISE check_violation USING CONSTRAINT='action_send_scope_check';
  END IF;
  -- One at a time per caller, so a repeat finds the first and sends that arrive
  -- together are counted together.
  PERFORM pg_advisory_xact_lock(hashtextextended('action_send:'||caller_kind||':'||caller_id,0));
  SELECT p.send,p.same INTO earlier
    FROM public.action_send_pressed(caller_kind,caller_id,press,action_name,entity,checked_fields) p;
  -- A repeat changes nothing of the first send, its release included.
  IF FOUND THEN
    IF earlier.same THEN RETURN earlier.send; END IF;
    RAISE check_violation USING CONSTRAINT='action_send_press_used';
  END IF;
  IF (SELECT count(*) FROM public.action_send s JOIN public.action_send_grant g ON g.send_id=s.id
      WHERE s.status='pending' AND s.requested_by_kind=caller_kind AND s.requested_by=caller_id
        AND g.expires_at>clock_timestamp()) >= 20 THEN
    RAISE check_violation USING CONSTRAINT='action_send_waiting_check';
  END IF;
  send=public.action_send_enqueue(action_name,connection_name,operation_name,entity,checked_fields,caller_kind,caller_id,
    caller_roles,caller_via,caller_client,caller_session,request,dataset_name,declared_fields,declared_operation_digest);
  UPDATE public.action_send_grant g SET asked_at=least(asked,g.issued_at),caller_attributes=attributes,caller_key=credential_key
    WHERE g.send_id=send;
  UPDATE public.action_send SET action_entity=declared_entity,key_dimension=declared_key,
    required_datasets=declared_datasets,press_id=press,run_seconds=declared_run_seconds,
    -- Only a clear no leaves without one.
    needs_release=require_release IS DISTINCT FROM false,
    -- What a handler is given: the very values the take compares with today's.
    requested_attributes=CASE WHEN caller_kind='person' THEN attributes END
    WHERE id=send;
  RETURN send;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean) TO api_rw;
--> statement-breakpoint
-- Whether whoever asked for a send still holds what it was decided with. A person is not
-- suspended, has every role they had and exactly the same row attributes, and nobody ended the
-- sign-in they asked with. An account's key is not revoked. It is asked as a send is taken, for
-- its first run and for each one after a wait, and as one is continued. A wake gets a grant
-- anew and keeps the time, the values and the key of the press: the api decides it with what
-- holds today, and where that is not what the person pressed with, the send ends here.
-- The 5 seconds forgive the clocks' difference, as a request does (auth/revocation.ts).
CREATE FUNCTION public.action_send_held(send uuid) RETURNS boolean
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
REVOKE ALL ON FUNCTION public.action_send_held(uuid) FROM public;
--> statement-breakpoint
create or replace function public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text) returns public.action_send
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare pending public.action_send; authorized public.action_send_grant; observed timestamptz;
begin
  select * into pending from public.action_send where id=send and status='pending' for update;
  if not found then return null; end if;
  select * into authorized from public.action_send_grant where send_id=send for update;
  observed=clock_timestamp();
  if not found or authorized.consumed_at is not null or
    (authorized.connection,authorized.operation,authorized.body_digest,authorized.operation_digest) is distinct from (connection_name,operation_name,digest,expected_operation_digest) then
    return null;
  end if;
  if authorized.expires_at <= observed then
    update public.action_send set status='failed',reason='grant_expired',finished_at=observed where id=send;
    return null;
  end if;
  -- Before the grant is spent: everything the api decided with must still hold.
  if not public.action_send_held(send) then
    update public.action_send set status='failed',reason='access_changed',finished_at=observed where id=send;
    return null;
  end if;
  -- One that waits for a release stays pending until it has a live one.
  if pending.needs_release and (pending.released_until is null or pending.released_until <= observed) then
    return null;
  end if;
  update public.action_send_grant set consumed_at=observed where send_id=send;
  update public.action_send set status='sending',started_at=observed where id=send returning * into pending;
  return pending;
end $$;
--> statement-breakpoint
-- The oldest send that may leave now. It also ends what waited too long, and asks
-- the api for the releases that are missing: five at a time, since a release lasts
-- 30 seconds and one lane sends. The one asked for longest ago comes last, so one
-- the api cannot decide holds up no other. `waits` says that an older send was asked
-- about in the last seconds, so the sender may give the api that long to answer
-- before it takes a younger one. There is always one row, with no id where none may
-- leave.
CREATE FUNCTION public.action_send_next() RETURNS TABLE(id uuid,connection text,waits boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE observed timestamptz=clock_timestamp(); wanted uuid; busy integer; ready public.action_send;
BEGIN
  WITH ended AS MATERIALIZED (
    SELECT s.id FROM public.action_send s JOIN public.action_send_grant g ON g.send_id=s.id
      WHERE s.status='pending' AND g.expires_at<=observed
      ORDER BY s.requested_at,s.id LIMIT 100 FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.action_send s SET status='failed',reason='grant_expired',finished_at=observed
    FROM ended WHERE s.id=ended.id;
  SELECT count(*) INTO busy FROM public.action_send s WHERE s.status='pending' AND s.needs_release
    AND (s.released_until>observed OR s.release_wanted_at>observed-interval '10 seconds');
  FOR wanted IN
    WITH due AS MATERIALIZED (
      SELECT s.id FROM public.action_send s WHERE s.status='pending' AND s.needs_release
        AND (s.released_until IS NULL OR s.released_until<=observed)
        AND (s.release_wanted_at IS NULL OR s.release_wanted_at<=observed-interval '10 seconds')
        ORDER BY s.release_wanted_at NULLS FIRST,s.requested_at,s.id LIMIT greatest(5-busy,0)
        FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE public.action_send s SET release_wanted_at=observed FROM due WHERE s.id=due.id RETURNING s.id
  LOOP
    PERFORM pg_notify('action_release',wanted::text);
  END LOOP;
  SELECT s.* INTO ready FROM public.action_send s
    WHERE s.status='pending' AND (NOT s.needs_release OR s.released_until>observed)
    ORDER BY s.requested_at,s.id LIMIT 1;
  RETURN QUERY SELECT ready.id,ready.connection,EXISTS(SELECT FROM public.action_send s
    WHERE s.status='pending' AND s.needs_release AND s.release_wanted_at>observed-interval '3 seconds'
      AND (ready.id IS NULL OR (s.requested_at,s.id)<(ready.requested_at,ready.id)));
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_next() FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_next() TO sync_grant_consumer;
--> statement-breakpoint
-- What the api needs to ask the same questions again, for the sends the sender
-- waits for. `wanted` tells one request for a release from the next.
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
-- One request takes one release: a second answer to it changes nothing. `wanted` is
-- the request that was decided, so a yes to an older one releases nothing.
CREATE FUNCTION public.action_send_release(send uuid,wanted timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.action_send s SET released_until=clock_timestamp()+interval '30 seconds',release_wanted_at=NULL
    WHERE s.id=send AND s.status='pending' AND s.needs_release AND s.release_wanted_at=wanted
      AND EXISTS(SELECT FROM public.action_send_grant g WHERE g.send_id=s.id AND g.expires_at>clock_timestamp());
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_notify('action_send',send::text);
  RETURN true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_release(uuid,timestamptz) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_release(uuid,timestamptz) TO api_rw;
--> statement-breakpoint
-- A no ends the send, also one that was released and not taken yet. Where the sender
-- has asked anew since, the newer request is what decides.
CREATE FUNCTION public.action_send_release_refuse(send uuid,wanted timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.action_send s SET status='failed',reason='access_changed',finished_at=clock_timestamp()
    WHERE s.id=send AND s.status='pending' AND s.needs_release
      AND (s.release_wanted_at IS NULL OR s.release_wanted_at=wanted);
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_release_refuse(uuid,timestamptz) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_release_refuse(uuid,timestamptz) TO api_rw;
