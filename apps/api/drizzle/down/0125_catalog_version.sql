DROP TRIGGER catalog_write_record ON public.policy_tag_lineage_column;--> statement-breakpoint
DROP TRIGGER catalog_write_record ON public.policy_tag_lineage_flag;--> statement-breakpoint
DROP TRIGGER catalog_write_record ON public.policy_tag_lineage;--> statement-breakpoint
DROP TRIGGER catalog_write_record ON public.catalog_edge;--> statement-breakpoint
DROP TRIGGER catalog_write_record ON public.catalog_node;--> statement-breakpoint
DROP FUNCTION public.catalog_write_record();--> statement-breakpoint
DROP FUNCTION public.catalog_write_compact();--> statement-breakpoint
DROP TABLE "catalog_write";--> statement-breakpoint
DROP TABLE "catalog_horizon";
