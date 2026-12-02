-- Reverses 0097: the jobs role inserts a run's lineage record directly again.
GRANT INSERT ON public.policy_tag_lineage, public.policy_tag_lineage_flag, public.policy_tag_lineage_column TO jobs_rw;
--> statement-breakpoint
DROP FUNCTION public.policy_tag_lineage_record(uuid, boolean, jsonb, jsonb);
