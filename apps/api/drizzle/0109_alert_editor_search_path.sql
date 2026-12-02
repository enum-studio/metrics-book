-- access_owner functions name pg_temp last, as 0035 set for the others.
set local role access_owner;
alter function public.alert_editors_apply(text,text,text,text,uuid,jsonb) set search_path=pg_catalog,public,pg_temp;
alter function public.team_alert_editor_departure() set search_path=pg_catalog,public,pg_temp;
reset role;
