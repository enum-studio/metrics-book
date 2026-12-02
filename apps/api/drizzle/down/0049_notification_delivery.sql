drop trigger notification_settings_reschedule on public.notification_setting;
drop function public.notification_settings_reschedule();
drop function public.notification_delivery_finish(uuid[],text,text);
drop function public.notification_delivery_take();
drop function public.notification_queue(uuid,text[]);
drop function public.notification_due(public.notification_setting,timestamptz);
drop table public.notification_delivery;
drop table public.notification_setting;
drop function public.notification_timezone_valid(text);
