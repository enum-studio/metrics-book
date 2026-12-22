-- Reverses 0154: a saved target waits for the next chain again.
drop trigger record_publish_change_note on public.record_version;
--> statement-breakpoint
drop function public.record_publish_change_note();
--> statement-breakpoint
DROP TABLE "record_publish_change";
