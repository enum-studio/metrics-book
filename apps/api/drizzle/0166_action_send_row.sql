CREATE TABLE "action_send_row" (
	"send_id" uuid PRIMARY KEY NOT NULL,
	"columns" jsonb NOT NULL,
	CONSTRAINT "action_send_row_columns_check" CHECK (jsonb_typeof("action_send_row"."columns") = 'object' and "action_send_row"."columns" <> '{}'::jsonb and octet_length("action_send_row"."columns"::text) <= 32768)
);
--> statement-breakpoint
ALTER TABLE "action_send_row" ADD CONSTRAINT "action_send_row_send_id_action_send_id_fk" FOREIGN KEY ("send_id") REFERENCES "public"."action_send"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- What the api read of the row for the action's handler (`from_row`). Backups leave the
-- rows out, so pg_dump only locks the table. Nobody reads the table itself: the api
-- writes through one function and the sender reads through another.
REVOKE ALL ON TABLE public.action_send_row FROM PUBLIC, backup_reader;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.action_send_row TO backup_reader;
--> statement-breakpoint
-- Kept in the transaction that queues the send. A repeated press finds what the first
-- one kept, and nothing is kept for a send that was taken or has ended.
CREATE FUNCTION public.action_send_row_keep(send uuid,read_columns jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.action_send s WHERE s.id=send AND s.status='pending' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.action_send_row(send_id,columns) VALUES(send,read_columns) ON CONFLICT (send_id) DO NOTHING;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_row_keep(uuid,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_row_keep(uuid,jsonb) TO api_rw;
--> statement-breakpoint
-- Only while the sender holds the send, so a value is read after every check of the take.
CREATE FUNCTION public.action_send_row_read(send uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT r.columns FROM public.action_send_row r JOIN public.action_send s ON s.id=r.send_id
    WHERE s.id=send AND s.status='sending'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_row_read(uuid) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_send_row_read(uuid) TO sync_grant_consumer;
--> statement-breakpoint
-- A trigger and not each function that ends a send: there are many, and one that forgot
-- would leave the values behind.
CREATE FUNCTION public.action_send_row_drop() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  DELETE FROM public.action_send_row r WHERE r.send_id=NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_send_row_drop() FROM public;
--> statement-breakpoint
CREATE TRIGGER action_send_row_drop AFTER UPDATE OF status ON public.action_send
  FOR EACH ROW WHEN (NEW.status IN ('done','failed')) EXECUTE FUNCTION public.action_send_row_drop();
