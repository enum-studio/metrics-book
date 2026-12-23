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
  update public.action_send_grant set consumed_at=observed where send_id=send;
  update public.action_send set status='sending',started_at=observed where id=send returning * into pending;
  return pending;
end $$;
--> statement-breakpoint
-- An action has no bucket of its own before 0155, and no send ends for access.
delete from public.query_rate where bucket='action';
alter table public.query_rate drop constraint query_rate_bucket_check;
alter table public.query_rate add constraint query_rate_bucket_check check (bucket in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read','alert_preview','chain_start'));
update public.action_send set reason='grant_expired' where reason='access_changed';
alter table public.action_send drop constraint action_send_reason_check;
alter table public.action_send add constraint action_send_reason_check check (reason is null or reason in ('grant_expired','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed'));
