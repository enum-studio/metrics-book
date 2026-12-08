CREATE TABLE "catalog_model_folder" (
	"path" text PRIMARY KEY NOT NULL,
	"readme" text NOT NULL,
	"summary" text,
	CONSTRAINT "catalog_model_folder_path_check" CHECK (char_length("catalog_model_folder"."path") <= 1024 and "catalog_model_folder"."path" ~ '^[A-Za-z0-9_-][A-Za-z0-9_.-]*(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$'),
	CONSTRAINT "catalog_model_folder_readme_check" CHECK (char_length("catalog_model_folder"."readme") between 1 and 32768),
	CONSTRAINT "catalog_model_folder_summary_check" CHECK (char_length("catalog_model_folder"."summary") between 1 and 300)
);
--> statement-breakpoint
REVOKE ALL ON public.catalog_model_folder FROM PUBLIC, api_rw, jobs_rw;
--> statement-breakpoint
GRANT SELECT ON public.catalog_model_folder TO api_rw;
--> statement-breakpoint
-- The catalog job replaces the folder READMEs with the graph.
GRANT INSERT, DELETE ON public.catalog_model_folder TO jobs_rw;
