DROP TRIGGER catalog_change_notify ON public.run_step;
DROP TRIGGER catalog_change_notify ON public.publish_intent;
DROP TRIGGER catalog_change_notify ON public.policy_tag_lineage_column;
DROP TRIGGER catalog_change_notify ON public.policy_tag_lineage_flag;
DROP TRIGGER catalog_change_notify ON public.policy_tag_lineage;
DROP TRIGGER catalog_change_notify ON public.catalog_edge;
DROP TRIGGER catalog_change_notify ON public.catalog_node;
DROP FUNCTION public.catalog_change_notify();
