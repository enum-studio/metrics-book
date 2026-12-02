-- Run after rolling the code back, as the migrator in one transaction.
-- Refuse to discard people's assignments and personal settings.
do $$ begin
  if exists(select from public.metric_owner) or exists(select from public.metric_follower)
    or exists(select from public.person_title) then
    raise exception 'Metric people settings would be lost' using errcode='55000';
  end if;
end $$;
drop trigger metric_person_erased on public."user";
drop function public.metric_person_erased();
drop function public.metric_people_read(text,text,text,text,uuid,text,boolean);
drop function public.metric_people_refusal(text,text,text,text,uuid,text,text,text[],text);
drop function public.metric_people_apply(text,text,text,text,uuid,jsonb);
drop table public.metric_follower;
drop table public.metric_owner;
drop table public.person_title;
delete from drizzle.__drizzle_migrations where created_at=1795547484034;
