DROP TRIGGER change_record_write ON public.policy_tag_lineage_column;--> statement-breakpoint
DROP TRIGGER change_record_write ON public.policy_tag_lineage_flag;--> statement-breakpoint
DROP TRIGGER change_record_write ON public.policy_tag_lineage;--> statement-breakpoint
DROP TRIGGER change_record_write ON public.catalog_edge;--> statement-breakpoint
DROP TRIGGER change_record_write ON public.catalog_node;--> statement-breakpoint
DROP FUNCTION public.change_record_write();--> statement-breakpoint
DROP FUNCTION public.change_record_compact(text);--> statement-breakpoint
DROP TABLE "change_record";--> statement-breakpoint
DROP TABLE "change_horizon";
