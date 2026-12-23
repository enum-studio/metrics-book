set local role access_owner;
drop function public.ask_in_search_limit_apply(text,text,text,text,uuid,jsonb);
reset role;
drop function public.ask_in_search_settle(uuid,text,int,int,int,int,bigint,text,boolean,int);
drop function public.ask_in_search_reserve(text,text,text,bigint,uuid);
drop function public.ask_in_search_project_open();
drop function public.ask_in_search_project_spent(timestamptz);
drop function public.ask_in_search_since(timestamptz,text);
drop table public.ask_in_search_use,public.ask_in_search_limit;
