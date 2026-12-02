-- The supervisor cannot finish a send after the whole container dies. Its
-- child has a 15-second lifetime; one minute leaves cleanup time without ever
-- making a consumed grant available for another outbound attempt.
create function public.action_send_recover() returns void
language sql security definer set search_path=pg_catalog,pg_temp as $$
  update public.action_send set status='failed',reason='sender_failed',finished_at=clock_timestamp()
    where status='sending' and started_at<clock_timestamp()-interval '1 minute'
$$;
revoke all on function public.action_send_recover() from public;
grant execute on function public.action_send_recover() to sync_grant_consumer;
