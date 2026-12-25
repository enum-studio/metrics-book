-- Reverses 0170. An older api names the rows of these sends as they are called now.
drop function public.action_send_row_not_in_data(uuid);
alter table public.action_send drop column row_not_in_data;
