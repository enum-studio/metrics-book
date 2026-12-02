drop function public.page_export_fail(uuid,text);
drop function public.page_export_finish(uuid,bytea);
grant update(status,reason,file,grant_digest,bearer_digest) on public.page_export to jobs_rw;
