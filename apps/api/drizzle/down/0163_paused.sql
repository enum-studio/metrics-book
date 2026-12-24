-- Reverses 0163. The older api knows no pause, so what is paused would run again: this
-- stops while anything is. A send ended by a pause keeps that nothing was sent, in the
-- nearest word there was before.
-- Held to the end, so no pause lands between the check and the drop.
lock table public.paused in access exclusive mode;
--> statement-breakpoint
do $$
begin
  if exists (select from public.paused) then
    raise exception 'an app or a connection is still paused and would run again; resume it first (mb access resume), or stop it at its own server and then resume it' using errcode='23514';
  end if;
end $$;
--> statement-breakpoint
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
CREATE OR REPLACE FUNCTION public.app_work_waiting(person text,opened jsonb) RETURNS TABLE(id uuid,app text,work text,
  title text,open_name text,open_key text,due date,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT w.id,w.app,w.work,w.title,w.open_name,w.open_key,w.due,w.created_at
    FROM jsonb_to_recordset(opened) AS o(app text,permissions jsonb,works jsonb,opens jsonb,attributes jsonb)
      JOIN public.app_work w ON w.app=o.app AND w.ended_at IS NULL
    WHERE o.works ? w.work AND o.opens ? w.open_name
      AND (w.for_people @> ARRAY[person] OR (o.permissions ? w.for_permission
        AND NOT EXISTS(SELECT FROM jsonb_each(w.where_values) f
          WHERE (o.attributes->f.key ?| ARRAY(SELECT jsonb_array_elements_text(f.value))) IS NOT TRUE)))
$$;
--> statement-breakpoint
DROP FUNCTION public.action_send_pause(uuid,text[]);
--> statement-breakpoint
DROP FUNCTION public.action_send_waiting(text,text[]);
--> statement-breakpoint
SET LOCAL ROLE access_owner;
DROP FUNCTION public.access_pause(text,text,text,text,uuid,text,text,boolean,text);
RESET ROLE;
--> statement-breakpoint
DROP TABLE public.paused;
--> statement-breakpoint
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_reason_check";
--> statement-breakpoint
UPDATE public.action_send SET reason='access_changed' WHERE reason='paused';
--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_reason_check" CHECK ("action_send"."reason" is null or "action_send"."reason" in ('grant_expired','access_changed','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed','answer_refused','token_refused','token_changes','handler_failed'));
