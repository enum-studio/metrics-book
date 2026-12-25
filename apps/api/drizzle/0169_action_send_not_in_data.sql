-- The row was not in the data at the press, and the person was shown so. The list of what
-- was sent says the same afterwards: no name is given that nobody knew then.
ALTER TABLE "action_send" ADD COLUMN "row_not_in_data" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
GRANT SELECT(row_not_in_data) ON public.action_send TO api_rw;
--> statement-breakpoint
-- Called in the transaction that queues the send. Nothing is said of one that was taken.
CREATE FUNCTION public.action_send_row_not_in_data(send uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.action_send SET row_not_in_data=true WHERE id=send AND status='pending'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_row_not_in_data(uuid) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_row_not_in_data(uuid) TO api_rw;
