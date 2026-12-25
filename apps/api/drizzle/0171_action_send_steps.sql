ALTER TABLE "action_send" ADD COLUMN "step_names" text[];--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "step_counts" integer[];--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "step_now" integer;--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "step_before" integer;--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_steps_check" CHECK (("action_send"."step_names" is null and "action_send"."step_counts" is null and "action_send"."step_now" is null and "action_send"."step_before" is null) or ("action_send"."step_names" is not null and "action_send"."step_counts" is not null and cardinality("action_send"."step_names") between 1 and 20 and array_position("action_send"."step_names", null) is null and array_position("action_send"."step_names", '') is null and length(array_to_string("action_send"."step_names", '')) <= 1200 and cardinality("action_send"."step_counts") = cardinality("action_send"."step_names") and array_position("action_send"."step_counts", null) is null and 0 <= all("action_send"."step_counts") and 1000 >= all("action_send"."step_counts") and ("action_send"."step_now" is null or ("action_send"."step_now" >= 1 and "action_send"."step_now" <= cardinality("action_send"."step_names"))) and ("action_send"."step_before" is null or ("action_send"."step_now" is not null and "action_send"."step_before" >= 1 and "action_send"."step_before" <= cardinality("action_send"."step_names")))));
--> statement-breakpoint
-- The words of the action's file as it was queued, and how often its handler named each.
-- With the send and for good, like what it did: words from git and counts, and nothing a
-- handler or a service wrote.
GRANT SELECT(step_names,step_counts,step_now,step_before) ON public.action_send TO api_rw;
--> statement-breakpoint
-- Called in the transaction that queues the send. A repeated press keeps the first words,
-- and nothing is said of a send that was taken.
CREATE FUNCTION public.action_send_steps_keep(send uuid,words text[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.action_send SET step_names=words,step_counts=array_fill(0,ARRAY[cardinality(words)])
    WHERE id=send AND status='pending' AND step_names IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_steps_keep(uuid,text[]) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_steps_keep(uuid,text[]) TO api_rw;
--> statement-breakpoint
-- The sender holds these to its deployed file before the first call, so that a number
-- means the same word on both sides.
CREATE FUNCTION public.action_send_steps_read(send uuid) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.step_names FROM public.action_send s WHERE s.id=send AND s.status='sending'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_steps_read(uuid) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_steps_read(uuid) TO sync_grant_consumer;
--> statement-breakpoint
-- A handler names the step it is on, by its number in the file, from 1. Only while the send
-- is being sent, and at most 1,000 times. True where it was kept, else nothing.
CREATE FUNCTION public.action_send_step(send uuid,step integer) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.action_send SET step_counts[step]=step_counts[step]+1,step_before=step_now,step_now=step
    WHERE id=send AND status='sending' AND step BETWEEN 1 AND cardinality(step_names)
      AND (SELECT sum(each) FROM unnest(step_counts) each)<1000
    RETURNING true
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_step(uuid,integer) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_step(uuid,integer) TO sync_grant_consumer;
