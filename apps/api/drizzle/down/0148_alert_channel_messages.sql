-- Reverses 0148: what waits for a channel goes, with its stored state and the admins'
-- notices, and reconciliation is 0144's again.
create or replace function public.delivery_reconcile(expected_project text, expected_digest text) returns integer
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare deployed public.delivery_configuration; observed timestamptz; affected integer; total integer; messages integer; expired integer;
begin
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
    where (s.status='sending' and s.started_at<observed-interval '1 minute')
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
  return total+affected+messages+expired;
end $$;
--> statement-breakpoint
drop function public.alert_channel_finish(uuid,text,jsonb);
--> statement-breakpoint
drop function public.alert_channel_release(uuid);
--> statement-breakpoint
drop function public.alert_channel_take();
--> statement-breakpoint
drop function public.alert_channel_approve(uuid,text,jsonb);
--> statement-breakpoint
drop function public.alert_channel_end(uuid,text);
--> statement-breakpoint
drop function public.alert_channel_current(jsonb);
--> statement-breakpoint
drop function public.alert_channel_queue(uuid,text,text,date,jsonb);
--> statement-breakpoint
drop function public.alert_channel_told(text,text,date,jsonb);
--> statement-breakpoint
drop function public.alert_channel_refused(uuid,text,text,text,text);
--> statement-breakpoint
drop function public.alert_channel_notice(text,text,text,text);
--> statement-breakpoint
drop table public.alert_channel_event;
--> statement-breakpoint
drop table public.alert_channel_refusal;
--> statement-breakpoint
-- A check that waits for another try goes ahead at once: without the columns nothing holds it.
drop trigger alert_check_restart on public.alert_check;
--> statement-breakpoint
drop function public.alert_check_restart();
--> statement-breakpoint
ALTER TABLE "alert_check" DROP COLUMN "attempts";
--> statement-breakpoint
ALTER TABLE "alert_check" DROP COLUMN "not_before";
--> statement-breakpoint
delete from public.notification where kind='delivery';
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_link";
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_kind" CHECK (("notification"."kind"='alert' and "notification"."severity" is not null and "notification"."metric" is not null and "notification"."period" is not null
      and "notification"."question_id" is null and "notification"."question_event" is null and "notification"."question_label" is null and "notification"."question_routed_to" is null)
      or ("notification"."kind"='question' and "notification"."question_id" is not null and "notification"."question_event" in ('asked','answered','verified')
      and "notification"."rule"='question:'||"notification"."question_event" and "notification"."severity" is null and "notification"."metric" is null and "notification"."period" is null
      and "notification"."value" is null and "notification"."change" is null and "notification"."group"='{}'::jsonb and not "notification"."withheld" and "notification"."follow_up" is null
      and "notification"."catalog_sync_id" is null and "notification"."semantic_source_digest" is null and "notification"."personal_rule_id" is null
      and cardinality("notification"."unmasked_tags")=0
      and char_length("notification"."question_label") >= 1 and char_length("notification"."question_label") <= 200 and "notification"."question_label" !~ '[[:cntrl:]]'
      and char_length("notification"."question_routed_to") >= 1 and char_length("notification"."question_routed_to") <= 200 and "notification"."question_routed_to" !~ '[[:cntrl:]]'));
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_link" CHECK (("notification"."kind"='alert' and "notification"."link" ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$') or ("notification"."kind"='question' and "notification"."link"='/questions/'||"notification"."question_id"::text));
