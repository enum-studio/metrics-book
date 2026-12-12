-- The api keeps the tag catalogs masking reads (services/masking-warm.ts) and
-- reads them again when they may have changed, instead of on a clock. So
-- every statement that writes a table the tag catalog is read from, and
-- every statement that changes which runs are in force (a publish intent,
-- a passed publish or rollback step), notifies channel catalog_change in
-- the writer's own transaction. Postgres delivers it on commit only, once
-- per transaction, and never to a reader's request: a notice only starts a
-- reload, and each reader still checks the change mark (0126) itself.
CREATE FUNCTION public.catalog_change_notify() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
begin
  perform pg_notify('catalog_change', '');
  return null;
end $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.catalog_change_notify() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER catalog_change_notify AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.catalog_node
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_change_notify();
--> statement-breakpoint
CREATE TRIGGER catalog_change_notify AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.catalog_edge
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_change_notify();
--> statement-breakpoint
CREATE TRIGGER catalog_change_notify AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_change_notify();
--> statement-breakpoint
CREATE TRIGGER catalog_change_notify AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage_flag
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_change_notify();
--> statement-breakpoint
CREATE TRIGGER catalog_change_notify AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.policy_tag_lineage_column
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_change_notify();
--> statement-breakpoint
CREATE TRIGGER catalog_change_notify AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.publish_intent
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_change_notify();
--> statement-breakpoint
CREATE TRIGGER catalog_change_notify AFTER INSERT OR UPDATE ON public.run_step
  FOR EACH ROW WHEN (NEW.status = 'passed' AND NEW.kind IN ('publish', 'rollback'))
  EXECUTE FUNCTION public.catalog_change_notify();
