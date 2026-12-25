CREATE TABLE "action_send_result" (
	"send_id" uuid PRIMARY KEY NOT NULL,
	"result" jsonb,
	"run" jsonb,
	"kept_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "action_send_result_shape_check" CHECK (("action_send_result"."result" is null or (jsonb_typeof("action_send_result"."result") = 'object' and octet_length("action_send_result"."result"::text) <= 2097152)) and ("action_send_result"."run" is null or (jsonb_typeof("action_send_result"."run") = 'object' and octet_length("action_send_result"."run"::text) <= 524288)))
);
--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_scope_check";--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_body_check";--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_reason_check";--> statement-breakpoint
ALTER TABLE "action_send" ALTER COLUMN "entity_key" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "press_id" uuid;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "run_seconds" integer;--> statement-breakpoint
ALTER TABLE "action_send_result" ADD CONSTRAINT "action_send_result_send_id_action_send_id_fk" FOREIGN KEY ("send_id") REFERENCES "public"."action_send"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "action_send_press_idx" ON "action_send" USING btree ("requested_by_kind","requested_by","press_id") WHERE "action_send"."press_id" is not null;--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_run_seconds_check" CHECK ("action_send"."run_seconds" is null or ("action_send"."run_seconds" >= 0 and "action_send"."run_seconds" <= 3600));--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_scope_check" CHECK (("action_send"."action_entity" is null and "action_send"."key_dimension" is null and "action_send"."required_datasets" is null) or ("action_send"."action_entity" is null and "action_send"."key_dimension" is null and "action_send"."required_datasets" is not null and cardinality("action_send"."required_datasets") = 0) or ("action_send"."action_entity" is not null and length("action_send"."action_entity") > 0 and ("action_send"."key_dimension" is null or length("action_send"."key_dimension") > 0) and "action_send"."required_datasets" is not null and cardinality("action_send"."required_datasets") > 0 and array_position("action_send"."required_datasets", null) is null and array_position("action_send"."required_datasets", '') is null));--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_body_check" CHECK (("action_send"."entity_key" is null or (length("action_send"."entity_key") >= 1 and length("action_send"."entity_key") <= 1024)) and jsonb_typeof("action_send"."fields") = 'object' and octet_length(jsonb_build_object('action', "action_send"."action", 'entity_key', "action_send"."entity_key", 'fields', "action_send"."fields")::text) <= 32768);--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_reason_check" CHECK ("action_send"."reason" is null or "action_send"."reason" in ('grant_expired','access_changed','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed','answer_refused','token_refused','token_changes','handler_failed'));
--> statement-breakpoint
-- Backups leave the rows out, so pg_dump only locks the table: what a service
-- answered is kept for a day, and never in an archive.
REVOKE ALL ON TABLE public.action_send_result FROM PUBLIC, backup_reader;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.action_send_result TO backup_reader;
--> statement-breakpoint
DROP VIEW public.action_send_pending;
--> statement-breakpoint
-- `person` is who asked, for a handler: their address and the roles the send
-- was queued with, both from the database and nothing the caller typed.
CREATE VIEW public.action_send_pending WITH (security_barrier=true) AS
  SELECT s.*, jsonb_build_object('action',s.action,'entity_key',s.entity_key,'fields',s.fields)::text AS body,
    jsonb_build_object(
      'email', (SELECT u.email FROM public."user" u WHERE s.requested_by_kind='person' AND u.id=s.requested_by),
      'roles', to_jsonb(coalesce((SELECT e.roles FROM public.action_send_grant g
        JOIN public.audit_event e ON e.id=g.audit_id WHERE g.send_id=s.id), '{}'::text[]))) AS person
  FROM public.action_send s WHERE s.status='pending';
--> statement-breakpoint
REVOKE ALL ON public.action_send_pending FROM public;
--> statement-breakpoint
GRANT SELECT ON public.action_send_pending TO sync_grant_consumer;
--> statement-breakpoint
-- The send a press already queued, and whether this asks for the same thing.
CREATE FUNCTION public.action_send_pressed(caller_kind text,caller_id text,press uuid,
  action_name text,entity text,checked_fields jsonb)
RETURNS TABLE(send uuid,same boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.id, s.body_digest=encode(sha256(convert_to(jsonb_build_object('action',action_name,'entity_key',entity,'fields',checked_fields)::text,'UTF8')),'hex')
    FROM public.action_send s
    WHERE s.requested_by_kind=caller_kind AND s.requested_by=caller_id AND s.press_id=press
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_pressed(text,text,uuid,text,text,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_pressed(text,text,uuid,text,text,jsonb) TO api_rw;
--> statement-breakpoint
-- Every send names its press, so there is no way to queue one twice.
REVOKE EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text) FROM api_rw;
--> statement-breakpoint
CREATE FUNCTION public.action_send_enqueue(action_name text,connection_name text,operation_name text,
  entity text,checked_fields jsonb,caller_kind text,caller_id text,caller_roles text[],caller_via text,
  caller_client text,caller_session text,request uuid,dataset_name text,declared_fields jsonb,declared_operation_digest text,
  declared_entity text,declared_key text,declared_datasets text[],
  asked timestamptz,attributes jsonb,credential_key text,press uuid,declared_run_seconds integer) RETURNS uuid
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
    required_datasets=declared_datasets,press_id=press,run_seconds=declared_run_seconds WHERE id=send;
  RETURN send;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer) TO api_rw;
--> statement-breakpoint
DROP FUNCTION public.action_send_scope(uuid,text,text,boolean);
--> statement-breakpoint
-- The typed fields go only to whoever typed them.
CREATE FUNCTION public.action_send_scope(send uuid,caller_id text,caller_kind text,caller_is_admin boolean)
RETURNS TABLE(action text,connection text,operation text,operation_digest text,action_entity text,entity_key text,key_dimension text,required_datasets text[],fields jsonb,own boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.action,s.connection,s.operation,s.operation_digest,s.action_entity,s.entity_key,s.key_dimension,s.required_datasets,
      CASE WHEN s.requested_by=caller_id AND s.requested_by_kind=caller_kind THEN s.fields END,
      s.requested_by=caller_id AND s.requested_by_kind=caller_kind
    FROM public.action_send s
    WHERE s.id=send AND s.required_datasets IS NOT NULL
      AND ((s.requested_by=caller_id AND s.requested_by_kind=caller_kind) OR caller_is_admin)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_scope(uuid,text,text,boolean) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_scope(uuid,text,text,boolean) TO api_rw;
--> statement-breakpoint
CREATE FUNCTION public.action_send_result_read(send uuid,caller_id text,caller_kind text)
RETURNS TABLE(result jsonb,run jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT r.result,r.run FROM public.action_send_result r JOIN public.action_send s ON s.id=r.send_id
    WHERE s.id=send AND s.requested_by=caller_id AND s.requested_by_kind=caller_kind
      AND r.kept_at>clock_timestamp()-interval '24 hours'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_result_read(uuid,text,text) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_result_read(uuid,text,text) TO api_rw;
--> statement-breakpoint
-- The sender hands over what a send gave back, and how a handler's run ended,
-- with the outcome and in one transaction.
CREATE FUNCTION public.action_send_finish(send uuid,result text,failure_reason text,answer jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM public.action_send_finish(send,result,failure_reason);
  IF answer IS NOT NULL THEN
    INSERT INTO public.action_send_result(send_id,result) VALUES(send,answer);
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.action_send_finish(send uuid,result text,failure_reason text,answer jsonb,ran jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM public.action_send_finish(send,result,failure_reason);
  INSERT INTO public.action_send_result(send_id,result,run) VALUES(send,answer,ran);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_finish(uuid,text,text,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_finish(uuid,text,text,jsonb) TO sync_grant_consumer;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_finish(uuid,text,text,jsonb,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_finish(uuid,text,text,jsonb,jsonb) TO sync_grant_consumer;
--> statement-breakpoint
-- A run is abandoned a minute after the longest it may take, and what it gave
-- back goes a day after it ended.
CREATE OR REPLACE FUNCTION public.action_send_recover() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.action_send SET status='failed',reason='sender_failed',finished_at=clock_timestamp()
    WHERE status='sending' AND started_at<clock_timestamp()-make_interval(secs=>60+coalesce(run_seconds,0));
  DELETE FROM public.action_send_result WHERE kept_at<clock_timestamp()-interval '24 hours'
$$;
--> statement-breakpoint
-- Reconciliation also drops old results; the rest is as 0148 wrote it.
create or replace function public.delivery_reconcile(expected_project text, expected_digest text) returns integer
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare deployed public.delivery_configuration; observed timestamptz; affected integer; total integer; messages integer; expired integer;
  ended record; channels integer=0; past integer;
begin
  -- Nothing from a destination is kept past a day, whatever is deployed, also
  -- where the project no longer has a connection action and no lane runs.
  delete from public.action_send_result r where r.send_id in (
    select send_id from public.action_send_result where kept_at<clock_timestamp()-interval '24 hours'
    order by kept_at limit 1000 for update skip locked);
  select * into deployed from public.delivery_configuration
    where singleton and project_name=expected_project and digest=expected_digest for share;
  if not found then return 0; end if;
  observed=clock_timestamp();
  -- Lock the same row as take before deciding. Fresh in-flight work retains
  -- its consumed grant and can finish; terminal rows never become pending.
  with candidates as materialized (
    select s.id,case when s.status='sending' then 'sender_failed'
      when not (s.action||'/'||s.connection||'/'||s.operation||'/'||s.operation_digest)=any(deployed.action_bindings)
        then 'connection_changed' else 'grant_expired' end as reason
    from public.action_send s
    where (s.status='sending' and s.started_at<observed-make_interval(secs=>60+coalesce(s.run_seconds,0)))
      or (s.status='pending' and (
        not (s.action||'/'||s.connection||'/'||s.operation||'/'||s.operation_digest)=any(deployed.action_bindings)
        or exists(select from public.action_send_grant g where g.send_id=s.id and g.expires_at<=observed)))
    order by s.requested_at,s.id limit 100 for update of s skip locked
  )
  update public.action_send s set status='failed',reason=c.reason,finished_at=observed
    from candidates c where s.id=c.id;
  get diagnostics total=row_count;
  with candidates as materialized (
    select d.notification_id,d.channel,case when d.status='sending' then 'sender_failed' else 'channel_disabled' end as reason
    from public.notification_delivery d
    where (d.status='pending' and not d.channel=any(deployed.channels))
      or (d.status='sending' and d.attempted_at<observed-interval '1 minute')
    order by d.due_at,d.notification_id,d.channel limit 100 for update of d skip locked
  )
  update public.notification_delivery d set status='failed',reason=c.reason
    from candidates c where (d.notification_id,d.channel)=(c.notification_id,c.channel);
  get diagnostics affected=row_count;
  -- The same for alert messages. The lane may no longer run to do it: a project that
  -- turned its last channel off has none.
  with candidates as materialized (
    select e.message_id,e.sequence,case when e.status='sending' then 'sender_failed' else 'channel_disabled' end as reason
    from public.alert_message_event e
    where (e.status='pending' and not e.channel=any(deployed.channels))
      or (e.status='sending' and e.attempted_at<observed-interval '1 minute')
    order by e.due_at,e.message_id,e.sequence limit 100 for update of e skip locked
  )
  update public.alert_message_event e set status='failed',reason=c.reason,review_pending=false,payload=null
    from candidates c where (e.message_id,e.sequence)=(c.message_id,c.sequence);
  get diagnostics messages=row_count;
  -- A message keeps the values it showed so that later checks know them. A period is a
  -- day, a week or a month, so 90 days after its first day no check needs them.
  with candidates as materialized (
    select m.id from public.alert_message m
    where m.period<(observed at time zone 'UTC')::date-90 and m.created_at<observed-interval '90 days'
    order by m.period,m.id limit 100 for update of m skip locked
  )
  delete from public.alert_message m using candidates c where m.id=c.id;
  get diagnostics expired=row_count;
  -- The project turned Slack off, or no sender took the message for two days. Turning Slack
  -- off is a choice and needs no notice; the other does.
  for ended in with candidates as materialized (
    select e.channel,e.rule,e.period,e.sequence,
      case when 'slack'=any(deployed.channels) then 'expired' else 'channel_disabled' end as reason
    from public.alert_channel_event e
    where e.status='pending' and (not 'slack'=any(deployed.channels) or e.created_at<observed-interval '48 hours')
    order by e.created_at limit 100 for update of e skip locked
  )
  update public.alert_channel_event e set status='failed',reason=c.reason,not_before=null
    from candidates c where (e.channel,e.rule,e.period,e.sequence)=(c.channel,c.rule,c.period,c.sequence)
    returning e.channel,e.rule,e.reason,e.state->>'metric' as metric
  loop
    channels=channels+1;
    if ended.reason<>'channel_disabled' then
      perform public.alert_channel_notice(ended.channel,ended.rule,ended.metric,ended.reason);
    end if;
  end loop;
  -- One lost while sending ends as at the lane's next claim.
  for ended in select e.handle,case when e.released_at is null then 'not_reviewed' else 'sender_failed' end as reason
    from public.alert_channel_event e where e.status='sending' and e.attempted_at<observed-interval '1 minute'
    order by e.attempted_at limit 100 for update skip locked
  loop
    channels=channels+1;
    perform public.alert_channel_end(ended.handle,ended.reason);
  end loop;
  with candidates as materialized (
    select e.channel,e.rule,e.period,e.sequence from public.alert_channel_event e
    where e.period<(observed at time zone 'UTC')::date-90 and e.created_at<observed-interval '90 days'
      and e.status not in ('pending','sending')
    order by e.created_at limit 100 for update of e skip locked
  )
  delete from public.alert_channel_event e using candidates c
    where (e.channel,e.rule,e.period,e.sequence)=(c.channel,c.rule,c.period,c.sequence);
  get diagnostics past=row_count;
  return total+affected+messages+expired+channels+past;
end $$;
