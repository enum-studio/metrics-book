CREATE TABLE "paused" (
	"name" text PRIMARY KEY NOT NULL,
	"paused_by" text NOT NULL,
	"paused_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"reason" text,
	CONSTRAINT "paused_name_check" CHECK ("paused"."name" ~ '^[a-z][a-z0-9_]{0,62}$'),
	CONSTRAINT "paused_by_check" CHECK (length("paused"."paused_by") >= 1 and length("paused"."paused_by") <= 256),
	CONSTRAINT "paused_at_check" CHECK (isfinite("paused"."paused_at")),
	CONSTRAINT "paused_reason_check" CHECK ("paused"."reason" is null or (char_length("paused"."reason") between 1 and 200 and btrim("paused"."reason")="paused"."reason" and "paused"."reason" !~ '[[:cntrl:]\u0080-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]'))
);
--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_reason_check";--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_reason_check" CHECK ("action_send"."reason" is null or "action_send"."reason" in ('grant_expired','access_changed','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed','answer_refused','token_refused','token_changes','handler_failed','paused'));
--> statement-breakpoint
-- Everyone who holds something back reads it, and only access_pause writes it. The jobs
-- role asks whether a name is paused and reads no more. It is in a backup, so a restore
-- keeps every pause that stood when the backup was made.
REVOKE ALL ON TABLE public.paused FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE public.paused TO api_rw,backup_reader;
--> statement-breakpoint
GRANT SELECT(name) ON TABLE public.paused TO jobs_rw;
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE ON TABLE public.paused TO access_owner;
--> statement-breakpoint
-- Pauses or resumes one name, with one audit row in the same transaction. The api asked
-- Cerbos and holds the name against the project's files first. A name that is already as
-- asked changes nothing and leaves no row. An empty reason is none.
CREATE FUNCTION public.access_pause(person_id text,session_id text,channel text,client text,request uuid,
  kind text,target text,hold boolean,why text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE changed public.paused; operation text=CASE WHEN hold THEN 'access_pause' ELSE 'access_resume' END;
BEGIN
  PERFORM public.lock_access_state();
  IF channel NOT IN ('web','cli') OR NOT EXISTS(SELECT FROM public.session s JOIN public."user" u ON u.id=s.user_id
      WHERE s.id=session_id AND u.id=person_id AND s.expires_at>clock_timestamp() AND NOT u.banned)
    OR EXISTS(SELECT FROM public.access_impersonation WHERE target_session_id=session_id)
  THEN RAISE EXCEPTION 'Live original person session required' USING ERRCODE='42501'; END IF;
  IF (kind IN ('app','connection') AND hold IS NOT NULL) IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='paused_kind_check';
  END IF;
  IF hold THEN
    INSERT INTO public.paused(name,paused_by,reason) VALUES(target,person_id,nullif(btrim(why),''))
      ON CONFLICT DO NOTHING RETURNING * INTO changed;
  ELSE
    DELETE FROM public.paused p WHERE p.name=target RETURNING * INTO changed;
  END IF;
  IF changed.name IS NULL THEN RETURN; END IF;
  PERFORM public.access_event(person_id,session_id,channel,client,request,operation,kind||'/'||target,'allow','ok',
    CASE WHEN NOT hold THEN to_jsonb(changed) END,CASE WHEN hold THEN to_jsonb(changed) END);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_pause(text,text,text,text,uuid,text,text,boolean,text) FROM public;
--> statement-breakpoint
grant create on schema public to access_owner;
alter function public.access_pause(text,text,text,text,uuid,text,text,boolean,text) owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.access_pause(text,text,text,text,uuid,text,text,boolean,text) to api_rw;
reset role;
--> statement-breakpoint
-- Ends a send that waits, where its own connection or another it could call is paused.
-- The take knows only the send's own; the sender reads the others from the deployed files
-- and asks here first. The api asks too, for a send that waits for its release. It ends
-- nothing that is not paused, and nothing that is already being sent.
CREATE FUNCTION public.action_send_pause(send uuid,connections text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.action_send s SET status='failed',reason='paused',finished_at=clock_timestamp()
    WHERE s.id=send AND s.status='pending'
      AND EXISTS(SELECT FROM public.paused p WHERE p.name=s.connection OR p.name=ANY(connections));
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_pause(uuid,text[]) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_pause(uuid,text[]) TO api_rw,sync_grant_consumer;
--> statement-breakpoint
-- How many sends that wait a pause of this connection ends: its own, and those of the
-- handler actions that may call it, which the api reads from the deployed files.
CREATE FUNCTION public.action_send_waiting(connection_name text,handler_actions text[]) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT count(*)::integer FROM public.action_send s
    WHERE s.status='pending' AND (s.connection=connection_name OR s.action=ANY(handler_actions))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_waiting(text,text[]) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_waiting(text,text[]) TO api_rw;
--> statement-breakpoint
-- As 0158 left it, and a send whose connection is paused ends here.
create or replace function public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text) returns public.action_send
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare pending public.action_send; authorized public.action_send_grant; observed timestamptz; person jsonb;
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
  -- Before the grant is spent, so a send held here has surely done nothing and its part
  -- of a total no longer counts (action_total_used).
  if exists(select from public.paused p where p.name=pending.connection) then
    update public.action_send set status='failed',reason='paused',finished_at=observed where id=send;
    return null;
  end if;
  -- The API decided with the roles the person had then; the assigned values are
  -- those the enqueue read right after. A send leaves only while they are not
  -- suspended and still hold all of them. A number is held while it is no lower.
  if pending.requested_by_kind='person' then
    person=public.access_person(pending.requested_by);
    if not exists(select from public."user" u where u.id=pending.requested_by and not u.banned)
      or not coalesce((select e.roles from public.audit_event e where e.id=authorized.audit_id)
        <@ array(select jsonb_array_elements_text(person->'roles')),false)
      or exists(select from jsonb_each(pending.requested_attributes) asked(name,had),
        lateral (select person->'attributes'->asked.name as has) today
        where not case
          when jsonb_typeof(had) is distinct from jsonb_typeof(has) then false
          when jsonb_typeof(had)='number' then has::numeric >= had::numeric
          else had <@ has end) then
      update public.action_send set status='failed',reason='access_changed',finished_at=observed where id=send;
      return null;
    end if;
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
-- As 0162 made it, and nothing waits for anyone in a paused app: no list, no count and
-- no message, which this decides too. The pieces stay, and show again once it resumes.
CREATE OR REPLACE FUNCTION public.app_work_waiting(person text,opened jsonb) RETURNS TABLE(id uuid,app text,work text,
  title text,open_name text,open_key text,due date,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT w.id,w.app,w.work,w.title,w.open_name,w.open_key,w.due,w.created_at
    FROM jsonb_to_recordset(opened) AS o(app text,permissions jsonb,works jsonb,opens jsonb,attributes jsonb)
      JOIN public.app_work w ON w.app=o.app AND w.ended_at IS NULL
    WHERE NOT EXISTS(SELECT FROM public.paused p WHERE p.name=w.app)
      AND o.works ? w.work AND o.opens ? w.open_name
      AND (w.for_people @> ARRAY[person] OR (o.permissions ? w.for_permission
        AND NOT EXISTS(SELECT FROM jsonb_each(w.where_values) f
          WHERE (o.attributes->f.key ?| ARRAY(SELECT jsonb_array_elements_text(f.value))) IS NOT TRUE)))
$$;
