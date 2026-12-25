-- Reverses 0170. What each send came to stays; which steps it finished is gone.
drop function public.action_send_step(uuid,integer);
drop function public.action_send_steps_read(uuid);
drop function public.action_send_steps_keep(uuid,text[]);
alter table public.action_send drop constraint action_send_steps_check;
alter table public.action_send drop column step_before;
alter table public.action_send drop column step_now;
alter table public.action_send drop column step_counts;
alter table public.action_send drop column step_names;
