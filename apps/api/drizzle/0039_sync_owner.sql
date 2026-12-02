-- Keep sync function execution separate from table ownership and DDL.
do $$ begin
  if to_regrole('sync_owner') is null then
    raise exception 'Provision sync_owner before migrating' using errcode='42704';
  end if;
end $$;
--> statement-breakpoint
grant usage,create on schema public to sync_owner;
grant select,update on public.sync_admission to sync_owner;
grant select,insert,update on public.sync_authorization_request,public.sync_grant,public.sync_quota,public.sync_verification to sync_owner;
grant select on public.run,public.run_step to sync_owner;
grant insert on public.audit_event to sync_owner;
grant select(id) on public.audit_event to sync_owner;
grant usage on sequence public.audit_event_id_seq to sync_owner;
grant execute on function public.sync_lock(),public.sync_current(uuid),public.sync_limits_valid(jsonb) to sync_owner;
--> statement-breakpoint
create or replace function public.sync_audit_guard() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
  if (starts_with(new.action,'sync_') or new.resource_kind='sync' or new.sync_grant_id is not null)
    and current_user!='sync_owner' then raise insufficient_privilege; end if;
  return new;
end $$;
--> statement-breakpoint
alter function public.sync_verify(boolean,text,text,text,text,text,integer) owner to sync_owner;
alter function public.sync_admit(text,uuid,uuid,text,integer,text,integer,integer,integer,integer,uuid) owner to sync_owner;
alter function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb) owner to sync_owner;
alter function public.sync_commit_guard() owner to sync_owner;
alter function public.sync_consume(uuid) owner to sync_owner;
alter function public.sync_release_read(uuid) owner to sync_owner;
alter function public.sync_result(uuid,text,integer,integer,integer) owner to sync_owner;
alter function public.sync_revoke(uuid) owner to sync_owner;
alter function public.sync_poll(uuid) owner to sync_owner;
alter function public.sync_generation_leased(uuid) owner to sync_owner;
alter function public.sync_quota_observation(text) owner to sync_owner;
revoke create on schema public from sync_owner;
