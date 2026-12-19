-- Reverses 0147. The audit keeps the rows a channel's reader wrote: the older rule holds
-- for new rows alone.
alter table public.audit_event drop constraint audit_event_principal_kind_check;
--> statement-breakpoint
alter table public.audit_event add constraint audit_event_principal_kind_check check (audit_event.principal_kind in ('person', 'service_account', 'anonymous', 'system')) not valid;
