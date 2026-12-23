ALTER TABLE "action_send" ADD COLUMN "effect" text;--> statement-breakpoint
CREATE INDEX "action_send_requested_idx" ON "action_send" USING btree ("requested_at","id");--> statement-breakpoint
CREATE INDEX "action_send_effect_idx" ON "action_send" USING btree ("finished_at","id") WHERE "action_send"."effect" is null and "action_send"."finished_at" is not null;--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_effect_check" CHECK ("action_send"."effect" is null or ("action_send"."effect" in ('none','part','all','unknown') and "action_send"."status" in ('done','failed') and ("action_send"."effect" <> 'all' or "action_send"."status" = 'done') and ("action_send"."effect" <> 'none' or ("action_send"."status" = 'failed' and "action_send"."reason" is distinct from 'sender_failed'))));
--> statement-breakpoint
-- With the outcome, so the status says it after the record of the calls is gone.
GRANT SELECT(effect) ON public.action_send TO api_rw;
--> statement-breakpoint
-- What ended and has no effect yet, with the calls it is read from and nothing a handler
-- said. The api reads them, so the rule stands in one place (services/action-send.ts).
-- What was done and has no record any more stays without one.
CREATE FUNCTION public.action_send_ended(after_at timestamptz,after_id uuid)
RETURNS TABLE(id uuid,finished text,action text,connection text,operation text,operation_digest text,
  status text,reason text,run jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.id,s.finished_at::text,s.action,s.connection,s.operation,s.operation_digest,s.status,s.reason,
      jsonb_build_object('calls',r.run->'calls')
    FROM public.action_send s LEFT JOIN public.action_send_result r ON r.send_id=s.id
      AND r.kept_at>clock_timestamp()-interval '24 hours'
    WHERE s.effect IS NULL AND s.finished_at IS NOT NULL
      AND (s.status='failed' OR s.finished_at>clock_timestamp()-interval '24 hours')
      AND (after_at IS NULL OR (s.finished_at,s.id)>(after_at,after_id))
    ORDER BY s.finished_at,s.id LIMIT 200
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_ended(timestamptz,uuid) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_ended(timestamptz,uuid) TO api_rw;
--> statement-breakpoint
-- Said once: what a send did does not change afterwards.
CREATE FUNCTION public.action_send_keep_effect(send uuid,did text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.action_send SET effect=did WHERE id=send AND finished_at IS NOT NULL AND effect IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_keep_effect(uuid,text) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_keep_effect(uuid,text) TO api_rw;
--> statement-breakpoint
-- A page of what was sent, newest first: the caller's own, or everyone's where the api
-- decided that they may. The typed fields and a handler's own sentence go only to whoever
-- asked; of the others' runs come the calls alone, which the effect is read from.
CREATE FUNCTION public.action_send_list(caller_id text,caller_kind text,everyone boolean,
  before_at timestamptz,before_id uuid,page integer)
RETURNS TABLE(id uuid,action text,connection text,operation text,operation_digest text,action_entity text,
  entity_key text,key_dimension text,required_datasets text[],fields jsonb,own boolean,requested_by text,
  requested_by_kind text,requested_by_name text,status text,reason text,effect text,requested_at timestamptz,
  started_at timestamptz,finished_at timestamptz,at text,run jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.id,s.action,s.connection,s.operation,s.operation_digest,s.action_entity,s.entity_key,s.key_dimension,
      s.required_datasets,
      CASE WHEN s.requested_by=caller_id AND s.requested_by_kind=caller_kind THEN s.fields END,
      s.requested_by=caller_id AND s.requested_by_kind=caller_kind,
      s.requested_by,s.requested_by_kind,
      (SELECT u.name FROM public."user" u WHERE s.requested_by_kind='person' AND u.id=s.requested_by),
      s.status,s.reason,s.effect,s.requested_at,s.started_at,s.finished_at,
      to_char(s.requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      CASE WHEN s.requested_by=caller_id AND s.requested_by_kind=caller_kind THEN r.run
        ELSE jsonb_build_object('calls',r.run->'calls') END
    FROM public.action_send s LEFT JOIN public.action_send_result r ON r.send_id=s.id
      AND r.kept_at>clock_timestamp()-interval '24 hours'
    WHERE (everyone IS TRUE OR (s.requested_by=caller_id AND s.requested_by_kind=caller_kind))
      AND (before_at IS NULL OR (s.requested_at,s.id)<(before_at,before_id))
    ORDER BY s.requested_at DESC,s.id DESC LIMIT least(greatest(coalesce(page,1),1),101)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_list(text,text,boolean,timestamptz,uuid,integer) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_list(text,text,boolean,timestamptz,uuid,integer) TO api_rw;
