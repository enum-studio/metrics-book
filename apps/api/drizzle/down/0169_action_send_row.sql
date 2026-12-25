-- Reverses 0169. The values read from the row go with their table. A send that waits for
-- one is bound to its handler's digest, so the older sender sends nothing for it.
drop trigger action_send_row_drop on public.action_send;
drop function public.action_send_row_drop();
drop function public.action_send_row_read(uuid);
drop function public.action_send_row_keep(uuid,jsonb,text);
alter table public.action_send drop column row_digest;
drop table public.action_send_row;
