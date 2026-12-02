-- The policy tag lineage step of each run (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
-- decision 1). The runner runs the lineage check between transform and publish
-- and writes its flags keyed to the run, so a generation is never served before
-- its flags exist. It also writes every column's declared tags for the run, so
-- a column is never served before its tags are known. The API and the sync
-- read the tags and flags of the run they serve.
CREATE TABLE "policy_tag_lineage" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"declares_tags" boolean NOT NULL,
	"flagged" integer NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_tag_lineage_flagged_check" CHECK ("policy_tag_lineage"."flagged" >= 0 and ("policy_tag_lineage"."declares_tags" or "policy_tag_lineage"."flagged" = 0))
);
--> statement-breakpoint
CREATE TABLE "policy_tag_lineage_flag" (
	"run_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"tags" jsonb NOT NULL,
	"detail" jsonb NOT NULL,
	CONSTRAINT "policy_tag_lineage_flag_pkey" PRIMARY KEY("run_id","node_id"),
	CONSTRAINT "policy_tag_lineage_flag_node_id_check" CHECK ("policy_tag_lineage_flag"."node_id" ~ '^(dbt_column|raw_column):.' and char_length("policy_tag_lineage_flag"."node_id") <= 1024),
	CONSTRAINT "policy_tag_lineage_flag_tags_check" CHECK (jsonb_typeof("policy_tag_lineage_flag"."tags") = 'array' and jsonb_array_length("policy_tag_lineage_flag"."tags") between 1 and 256 and not jsonb_path_exists("policy_tag_lineage_flag"."tags", '$[*]?(@.type() != "string")'::jsonpath)),
	CONSTRAINT "policy_tag_lineage_flag_detail_check" CHECK (jsonb_typeof("policy_tag_lineage_flag"."detail") = 'object' and not jsonb_path_exists("policy_tag_lineage_flag"."detail", '$.*?(((@.type() != "object" || @."code".type() != "string") || @."origin".type() != "string") || @."suggestion".type() != "string")'::jsonpath))
);
--> statement-breakpoint
CREATE TABLE "policy_tag_lineage_column" (
	"run_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"tags" jsonb NOT NULL,
	"unfit" jsonb NOT NULL,
	CONSTRAINT "policy_tag_lineage_column_pkey" PRIMARY KEY("run_id","node_id"),
	CONSTRAINT "policy_tag_lineage_column_node_id_check" CHECK ("policy_tag_lineage_column"."node_id" ~ '^(dbt_column|raw_column):.' and char_length("policy_tag_lineage_column"."node_id") <= 1024),
	CONSTRAINT "policy_tag_lineage_column_tags_check" CHECK (jsonb_typeof("policy_tag_lineage_column"."tags") = 'array' and jsonb_array_length("policy_tag_lineage_column"."tags") <= 256 and not jsonb_path_exists("policy_tag_lineage_column"."tags", '$[*]?(@.type() != "string")'::jsonpath)),
	CONSTRAINT "policy_tag_lineage_column_unfit_check" CHECK (jsonb_typeof("policy_tag_lineage_column"."unfit") = 'array' and "policy_tag_lineage_column"."unfit" <@ "policy_tag_lineage_column"."tags")
);
--> statement-breakpoint
ALTER TABLE "policy_tag_lineage" ADD CONSTRAINT "policy_tag_lineage_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_tag_lineage_flag" ADD CONSTRAINT "policy_tag_lineage_flag_run_id_policy_tag_lineage_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."policy_tag_lineage"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_tag_lineage_column" ADD CONSTRAINT "policy_tag_lineage_column_run_id_policy_tag_lineage_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."policy_tag_lineage"("run_id") ON DELETE cascade ON UPDATE no action;

--> statement-breakpoint
REVOKE ALL ON public.policy_tag_lineage, public.policy_tag_lineage_flag, public.policy_tag_lineage_column FROM PUBLIC, api_rw, jobs_rw;
--> statement-breakpoint
GRANT SELECT ON public.policy_tag_lineage, public.policy_tag_lineage_flag, public.policy_tag_lineage_column TO api_rw;
--> statement-breakpoint
-- The lineage step writes a run's record, columns and flags once; the catalog job reads them back.
GRANT SELECT, INSERT ON public.policy_tag_lineage, public.policy_tag_lineage_flag, public.policy_tag_lineage_column TO jobs_rw;
