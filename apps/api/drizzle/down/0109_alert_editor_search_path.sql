set local role access_owner;
alter function public.alert_editors_apply(text,text,text,text,uuid,jsonb) set search_path=pg_catalog,public;
alter function public.team_alert_editor_departure() set search_path=pg_catalog,public;
reset role;
