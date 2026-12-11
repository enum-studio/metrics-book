CREATE TABLE "change_horizon" (
	"domain" text PRIMARY KEY NOT NULL,
	"horizon" "xid8" DEFAULT '0'::xid8 NOT NULL,
	CONSTRAINT "change_horizon_domain_check" CHECK ("change_horizon"."domain" ~ '^[a-z][a-z_]{0,31}$')
);
--> statement-breakpoint
CREATE TABLE "change_record" (
	"domain" text NOT NULL,
	"xid" "xid8" NOT NULL,
	CONSTRAINT "change_record_pkey" PRIMARY KEY("domain","xid")
);
--> statement-breakpoint
-- What a cached reading was resolved from changes only in a transaction that
-- records itself here (apps/api/src/services/change-marks.ts). Each writer
-- inserts its own transaction id, so no writer waits on another for it: one
-- row updated by every writer would queue all of them behind any open
-- transaction. A reader keeps the snapshot it resolved under and knows the
-- state changed when a committed row of its domain is missing from it.
INSERT INTO public.change_horizon (domain, horizon) VALUES ('catalog', '0');
--> statement-breakpoint
-- Deletes the domain's rows every running transaction already sees and moves
-- its horizon, which makes every earlier mark stale. A call that finds
-- another folding returns at once rather than wait for it.
CREATE FUNCTION public.change_record_compact(fold text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
declare
  next xid8 := pg_snapshot_xmin(pg_current_snapshot());
begin
  begin
    perform from public.change_horizon where domain = fold for update nowait;
  exception when lock_not_available then
    return false;
  end;
  delete from public.change_record where domain = fold and xid < next;
  update public.change_horizon set horizon = next where domain = fold and horizon < next;
  return true;
end $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.change_record_compact(text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.change_record_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
begin
  insert into public.change_record (domain, xid) values (TG_ARGV[0], pg_current_xact_id())
    on conflict do nothing;
  -- About one write statement in 64 folds the domain's record.
  if random() < 1.0 / 64 then
    perform public.change_record_compact(TG_ARGV[0]);
  end if;
  return null;
end $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.change_record_write() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.catalog_node
  FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('catalog');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.catalog_edge
  FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('catalog');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage
  FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('catalog');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage_flag
  FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('catalog');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage_column
  FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('catalog');
--> statement-breakpoint
REVOKE ALL ON public.change_record, public.change_horizon FROM PUBLIC, api_rw, jobs_rw, audit_writer, sync_grant_consumer;
--> statement-breakpoint
GRANT SELECT ON public.change_record, public.change_horizon TO api_rw;
