CREATE TABLE "catalog_horizon" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"horizon" "xid8" DEFAULT '0'::xid8 NOT NULL,
	CONSTRAINT "catalog_horizon_singleton_check" CHECK ("catalog_horizon"."id")
);
--> statement-breakpoint
CREATE TABLE "catalog_write" (
	"xid" "xid8" PRIMARY KEY NOT NULL
);
--> statement-breakpoint
-- What the tag catalog was read from changes only in a transaction that
-- records itself here (apps/api/src/services/catalog-version.ts). Each writer
-- inserts its own transaction id, so no writer waits on another for it, and a
-- reader that kept a catalog with the snapshot it read it in knows the
-- catalog changed when a committed row is missing from that snapshot.
INSERT INTO public.catalog_horizon (id, horizon) VALUES (true, '0');
--> statement-breakpoint
-- Deletes the rows every running transaction already sees and moves the
-- horizon, which makes every earlier reading stale. A call that finds another
-- folding returns at once rather than wait for it.
CREATE FUNCTION public.catalog_write_compact() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
declare
  next xid8 := pg_snapshot_xmin(pg_current_snapshot());
begin
  begin
    perform from public.catalog_horizon where id for update nowait;
  exception when lock_not_available then
    return false;
  end;
  delete from public.catalog_write where xid < next;
  update public.catalog_horizon set horizon = next where id and horizon < next;
  return true;
end $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.catalog_write_compact() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.catalog_write_record() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
begin
  insert into public.catalog_write (xid) values (pg_current_xact_id()) on conflict do nothing;
  -- About one write statement in 64 folds the log.
  if random() < 1.0 / 64 then
    perform public.catalog_write_compact();
  end if;
  return null;
end $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.catalog_write_record() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER catalog_write_record AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.catalog_node
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_write_record();
--> statement-breakpoint
CREATE TRIGGER catalog_write_record AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.catalog_edge
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_write_record();
--> statement-breakpoint
CREATE TRIGGER catalog_write_record AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_write_record();
--> statement-breakpoint
CREATE TRIGGER catalog_write_record AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage_flag
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_write_record();
--> statement-breakpoint
CREATE TRIGGER catalog_write_record AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage_column
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_write_record();
--> statement-breakpoint
REVOKE ALL ON public.catalog_write, public.catalog_horizon FROM PUBLIC, api_rw, jobs_rw, audit_writer, sync_grant_consumer;
--> statement-breakpoint
GRANT SELECT ON public.catalog_write, public.catalog_horizon TO api_rw;
