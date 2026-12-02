set local role access_owner;
drop function public.warehouse_resource_apply(text,text,text,text,uuid,text,bigint,jsonb);
reset role;
drop function public.warehouse_resource_reserve(text,boolean,bigint,uuid);
drop table public.warehouse_resource_usage,public.warehouse_resource_reservation,public.warehouse_resource_policy;
