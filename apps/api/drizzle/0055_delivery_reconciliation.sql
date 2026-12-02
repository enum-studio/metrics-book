-- Configuration belongs to the migrator. API callers cannot supply cancellation
-- lists, and an API from an older release cannot reconcile a newer deployment.
CREATE TABLE "delivery_configuration" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"project_name" text NOT NULL,
	"digest" text NOT NULL,
	"action_bindings" text[] NOT NULL,
	"channels" text[] NOT NULL,
	CONSTRAINT "delivery_configuration_singleton" CHECK ("delivery_configuration"."singleton"),
	CONSTRAINT "delivery_configuration_project" CHECK ("delivery_configuration"."project_name" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "delivery_configuration_digest" CHECK ("delivery_configuration"."digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "delivery_configuration_actions" CHECK (array_position("delivery_configuration"."action_bindings",null) is null and (cardinality("delivery_configuration"."action_bindings")=0 or array_to_string("delivery_configuration"."action_bindings",',') ~ '^([a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}/[a-f0-9]{64})(,[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}/[a-f0-9]{64})*$')),
	CONSTRAINT "delivery_configuration_channels" CHECK ("delivery_configuration"."channels" <@ array['inbox','email','slack']::text[] and array_position("delivery_configuration"."channels",null) is null and cardinality("delivery_configuration"."channels")<=3)
);

revoke all on public.delivery_configuration from public,api_rw,jobs_rw,sync_grant_consumer,sync_result_writer,backup_reader;
grant select on public.delivery_configuration to backup_reader;
--> statement-breakpoint
create function public.delivery_reconcile(expected_project text, expected_digest text) returns integer
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare deployed public.delivery_configuration; observed timestamptz; affected integer; total integer;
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
  return total+affected;
end $$;
revoke all on function public.delivery_reconcile(text,text) from public;
grant execute on function public.delivery_reconcile(text,text) to api_rw;
