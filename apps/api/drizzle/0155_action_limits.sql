ALTER TABLE "action_send" DROP CONSTRAINT "action_send_reason_check";--> statement-breakpoint
ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_bucket_check";--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_reason_check" CHECK ("action_send"."reason" is null or "action_send"."reason" in ('grant_expired','access_changed','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed'));--> statement-breakpoint
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read','alert_preview','chain_start','action'));
--> statement-breakpoint
-- A caller has at most 20 sends waiting. One lane sends for everyone, 15 seconds
-- for a send at most, so a full 20 are five minutes of sending, half the ten
-- minutes a send may wait. The API answers the refusal as rate_limited (services/actions.ts).
CREATE OR REPLACE FUNCTION public.action_send_enqueue(action_name text,connection_name text,operation_name text,
  entity text,checked_fields jsonb,caller_kind text,caller_id text,caller_roles text[],caller_via text,
  caller_client text,caller_session text,request uuid,dataset_name text,declared_fields jsonb,declared_operation_digest text,
  declared_entity text,declared_key text,declared_datasets text[]) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE send uuid;
BEGIN
  IF declared_entity IS NULL OR (dataset_name=ANY(declared_datasets)) IS DISTINCT FROM true THEN
    RAISE check_violation USING CONSTRAINT='action_send_scope_check';
  END IF;
  -- One at a time per caller, so sends that arrive together are counted together.
  PERFORM pg_advisory_xact_lock(hashtextextended('action_send:'||caller_kind||':'||caller_id,0));
  IF (SELECT count(*) FROM public.action_send s JOIN public.action_send_grant g ON g.send_id=s.id
      WHERE s.status='pending' AND s.requested_by_kind=caller_kind AND s.requested_by=caller_id
        AND g.expires_at>clock_timestamp()) >= 20 THEN
    RAISE check_violation USING CONSTRAINT='action_send_waiting_check';
  END IF;
  send=public.action_send_enqueue(action_name,connection_name,operation_name,entity,checked_fields,caller_kind,caller_id,
    caller_roles,caller_via,caller_client,caller_session,request,dataset_name,declared_fields,declared_operation_digest);
  UPDATE public.action_send SET action_entity=declared_entity,key_dimension=declared_key,required_datasets=declared_datasets WHERE id=send;
  RETURN send;
END $$;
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
  -- The API decided with the roles the person had then. A send leaves only while
  -- they are not suspended and still hold every one of them.
  if pending.requested_by_kind='person' and (
    not exists(select from public."user" u where u.id=pending.requested_by and not u.banned)
    or not coalesce((select e.roles from public.audit_event e where e.id=authorized.audit_id)
      <@ array(select jsonb_array_elements_text(public.access_person(pending.requested_by)->'roles')),false)) then
    update public.action_send set status='failed',reason='access_changed',finished_at=observed where id=send;
    return null;
  end if;
  update public.action_send_grant set consumed_at=observed where send_id=send;
  update public.action_send set status='sending',started_at=observed where id=send returning * into pending;
  return pending;
end $$;
