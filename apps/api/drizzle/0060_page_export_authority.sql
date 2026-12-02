revoke update(status,reason,file,grant_digest,bearer_digest) on public.page_export from jobs_rw;
--> statement-breakpoint
create function public.page_export_finish(target uuid, output bytea) returns boolean
language sql security definer set search_path=pg_catalog,pg_temp as $$
  with finished as (
    update public.page_export set status='done', file=output,
      grant_digest=null, bearer_digest=null, bearer_expires_at=null
    where id=target and status='running' and grant_expires_at>clock_timestamp() and expires_at>clock_timestamp()
    returning id
  ) select exists(select from finished)
$$;
revoke all on function public.page_export_finish(uuid,bytea) from public;
grant execute on function public.page_export_finish(uuid,bytea) to jobs_rw;
--> statement-breakpoint
create function public.page_export_fail(target uuid, failure text) returns boolean
language sql security definer set search_path=pg_catalog,pg_temp as $$
  with failed as (
    update public.page_export set status='failed', reason=failure,
      grant_digest=null, bearer_digest=null, bearer_expires_at=null
    where id=target and (
      (status='running' and failure in ('render_failed','invalid_pdf','too_large'))
      or (status='pending' and failure='grant_expired' and grant_expires_at<=clock_timestamp())
    )
    returning id
  ) select exists(select from failed)
$$;
revoke all on function public.page_export_fail(uuid,text) from public;
grant execute on function public.page_export_fail(uuid,text) to jobs_rw;
